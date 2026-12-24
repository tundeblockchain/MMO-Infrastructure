import * as cdk from 'aws-cdk-lib';
import * as apigwv2 from 'aws-cdk-lib/aws-apigatewayv2';
import * as apigwv2Integrations from 'aws-cdk-lib/aws-apigatewayv2-integrations';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as lambdaNodejs from 'aws-cdk-lib/aws-lambda-nodejs';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import { Construct } from 'constructs';
import * as path from 'path';
import { cdkDevStarterInventoryValue, DEV_STARTER_INVENTORY_ENV } from './dev-starter-inventory';

export interface ApiStackProps extends cdk.StackProps {
  readonly stageName: string;
  readonly table: dynamodb.ITable;
  readonly usersTable: dynamodb.ITable;
  readonly firebaseSecret: secretsmanager.ISecret;
  readonly gameJwtSecret: secretsmanager.ISecret;
  readonly zoneTicketSecret: secretsmanager.ISecret;
  readonly internalSaveApiSecret: secretsmanager.ISecret;
  /** Comma-separated verified emails that POST /users/me may promote. Empty = nobody. */
  readonly adminEmailAllowlist?: string;
}

export class ApiStack extends cdk.Stack {
  public readonly httpApi: apigwv2.HttpApi;

  constructor(scope: Construct, id: string, props: ApiStackProps) {
    super(scope, id, props);

    const prefix = `mmo-${props.stageName}`;
    const lambdasDir = path.join(__dirname, '..', 'lambdas');

    const commonEnv = {
      STAGE_NAME: props.stageName,
      TABLE_NAME: props.table.tableName,
      FIREBASE_SECRET_ARN: props.firebaseSecret.secretArn,
      GAME_JWT_SECRET_ARN: props.gameJwtSecret.secretArn,
      GAME_JWT_TTL_SECONDS: '86400',
      DEFAULT_ZONE_HOST: '127.0.0.1',
      DEFAULT_ZONE_PORT: '9050',
    };

    const lambdaDefaults: Partial<lambdaNodejs.NodejsFunctionProps> = {
      runtime: lambda.Runtime.NODEJS_24_X,
      memorySize: 512,
      timeout: cdk.Duration.seconds(15),
      bundling: {
        minify: true,
        sourceMap: true,
        target: 'node24',
        externalModules: [],
      },
      environment: commonEnv,
    };

    const createLambda = (
      id: string,
      props: Pick<lambdaNodejs.NodejsFunctionProps, 'functionName' | 'entry' | 'description'>
    ) => {
      const logGroup = new logs.LogGroup(this, `${id}Logs`, {
        retention: logs.RetentionDays.ONE_MONTH,
      });
      return new lambdaNodejs.NodejsFunction(this, id, {
        ...lambdaDefaults,
        logGroup,
        handler: 'handler',
        ...props,
      });
    };

    const authSessionFn = createLambda('AuthSessionFn', {
      functionName: `${prefix}-auth-session`,
      entry: path.join(lambdasDir, 'auth-session', 'handler.ts'),
      description:
        'Verify Firebase ID token and issue a short-lived signed ZoneServer ticket',
    });
    authSessionFn.addEnvironment('USERS_TABLE_NAME', props.usersTable.tableName);
    authSessionFn.addEnvironment('ZONE_TICKET_SECRET_ARN', props.zoneTicketSecret.secretArn);
    authSessionFn.addEnvironment('ZONE_TICKET_TTL_SECONDS', '300');
    authSessionFn.addEnvironment('ZONE_TICKET_AUDIENCE', 'zoneserver');
    authSessionFn.addEnvironment('ZONE_TICKET_ISSUER', 'mmo-api');
    props.usersTable.grantReadData(authSessionFn);
    props.zoneTicketSecret.grantRead(authSessionFn);
    props.firebaseSecret.grantRead(authSessionFn);

    const charactersFn = createLambda('CharactersFn', {
      functionName: `${prefix}-characters`,
      entry: path.join(lambdasDir, 'characters', 'handler.ts'),
      description: 'List/create characters and enter world',
    });

    const charactersSaveFn = createLambda('CharactersSaveFn', {
      functionName: `${prefix}-characters-save`,
      entry: path.join(lambdasDir, 'characters-save', 'handler.ts'),
      description:
        'GET /characters/{id} (JWT or internal key); PUT is ZoneServer X-Internal-Api-Key only',
    });

    // MMO-114: starter swords for equip testing. Omitted on prod by construction.
    const devStarterInventory = cdkDevStarterInventoryValue(props.stageName);
    if (devStarterInventory !== undefined) {
      charactersFn.addEnvironment(DEV_STARTER_INVENTORY_ENV, devStarterInventory);
      charactersSaveFn.addEnvironment(DEV_STARTER_INVENTORY_ENV, devStarterInventory);
    }

    const catalogFn = createLambda('CatalogFn', {
      functionName: `${prefix}-catalog`,
      entry: path.join(lambdasDir, 'catalog', 'handler.ts'),
      description: 'Read-only game metadata catalog API for ZoneServer',
    });

    const catalogWriteFn = createLambda('CatalogWriteFn', {
      functionName: `${prefix}-catalog-write`,
      entry: path.join(lambdasDir, 'catalog-write', 'handler.ts'),
      description: 'Authenticated catalog publish API (MMO-7 / MMO-27)',
    });
    catalogWriteFn.addEnvironment('USERS_TABLE_NAME', props.usersTable.tableName);
    props.usersTable.grantReadData(catalogWriteFn);

    const usersMeFn = createLambda('UsersMeFn', {
      functionName: `${prefix}-users-me`,
      entry: path.join(lambdasDir, 'users-me', 'handler.ts'),
      description:
        'GET/POST /users/me: upsert the signed-in Firebase user; promote to admin only if email is verified and allowlisted',
    });
    usersMeFn.addEnvironment('USERS_TABLE_NAME', props.usersTable.tableName);
    // Per-stage allowlist from CDK context / props / env. Empty fails closed.
    usersMeFn.addEnvironment(
      'ADMIN_EMAIL_ALLOWLIST',
      props.adminEmailAllowlist ?? ''
    );
    props.usersTable.grantReadWriteData(usersMeFn);
    props.firebaseSecret.grantRead(usersMeFn);

    // auth-session is granted UsersTable + ZoneServer ticket secret above.
    // It does not write the game table or mint 24h game JWTs.
    // The LiteNetLib connect-key secret (mmo-{stage}/zoneserver-connect-key)
    // is not granted to any Lambda. Inject ZONE_CONNECT_KEY_JSON only on a
    // future ZoneServer task role.
    const lambdaFunctions = [charactersFn, charactersSaveFn, catalogWriteFn];

    for (const fn of lambdaFunctions) {
      props.table.grantReadWriteData(fn);
      props.firebaseSecret.grantRead(fn);
      props.gameJwtSecret.grantRead(fn);
    }

    props.table.grantReadData(catalogFn);

    props.internalSaveApiSecret.grantRead(charactersSaveFn);
    charactersSaveFn.addEnvironment(
      'INTERNAL_SAVE_API_SECRET_ARN',
      props.internalSaveApiSecret.secretArn
    );

    this.httpApi = new apigwv2.HttpApi(this, 'HttpApi', {
      apiName: `${prefix}-api`,
      description: `MMO character API (${props.stageName})`,
      corsPreflight: {
        allowHeaders: ['Authorization', 'Content-Type', 'X-Internal-Api-Key'],
        allowMethods: [
          apigwv2.CorsHttpMethod.GET,
          apigwv2.CorsHttpMethod.POST,
          apigwv2.CorsHttpMethod.PUT,
          apigwv2.CorsHttpMethod.OPTIONS,
        ],
        allowOrigins: ['*'],
        maxAge: cdk.Duration.days(1),
      },
    });

    const authIntegration = new apigwv2Integrations.HttpLambdaIntegration(
      'AuthSessionIntegration',
      authSessionFn
    );
    const charactersIntegration = new apigwv2Integrations.HttpLambdaIntegration(
      'CharactersIntegration',
      charactersFn
    );
    const saveIntegration = new apigwv2Integrations.HttpLambdaIntegration(
      'CharactersSaveIntegration',
      charactersSaveFn
    );

    this.httpApi.addRoutes({
      path: '/auth/session',
      methods: [apigwv2.HttpMethod.POST],
      integration: authIntegration,
    });

    this.httpApi.addRoutes({
      path: '/characters',
      methods: [apigwv2.HttpMethod.GET, apigwv2.HttpMethod.POST],
      integration: charactersIntegration,
    });

    this.httpApi.addRoutes({
      path: '/characters/{characterId}/enter',
      methods: [apigwv2.HttpMethod.POST],
      integration: charactersIntegration,
    });

    this.httpApi.addRoutes({
      path: '/characters/{characterId}',
      methods: [apigwv2.HttpMethod.GET, apigwv2.HttpMethod.PUT],
      integration: saveIntegration,
    });

    const catalogIntegration = new apigwv2Integrations.HttpLambdaIntegration(
      'CatalogIntegration',
      catalogFn
    );

    const catalogWriteIntegration = new apigwv2Integrations.HttpLambdaIntegration(
      'CatalogWriteIntegration',
      catalogWriteFn
    );

    const usersMeIntegration = new apigwv2Integrations.HttpLambdaIntegration(
      'UsersMeIntegration',
      usersMeFn
    );

    this.httpApi.addRoutes({
      path: '/catalog/versions',
      methods: [apigwv2.HttpMethod.GET],
      integration: catalogIntegration,
    });

    this.httpApi.addRoutes({
      path: '/catalog/versions/latest',
      methods: [apigwv2.HttpMethod.GET],
      integration: catalogIntegration,
    });

    this.httpApi.addRoutes({
      path: '/catalog/{catalogType}/v/{version}',
      methods: [apigwv2.HttpMethod.GET],
      integration: catalogIntegration,
    });

    this.httpApi.addRoutes({
      path: '/catalog/{catalogType}/versions',
      methods: [apigwv2.HttpMethod.POST],
      integration: catalogWriteIntegration,
    });

    this.httpApi.addRoutes({
      path: '/users/me',
      methods: [apigwv2.HttpMethod.GET, apigwv2.HttpMethod.POST],
      integration: usersMeIntegration,
    });

    new cdk.CfnOutput(this, 'ApiUrl', {
      value: this.httpApi.apiEndpoint,
      exportName: `${prefix}-api-url`,
    });

    new cdk.CfnOutput(this, 'ApiId', {
      value: this.httpApi.apiId,
      exportName: `${prefix}-api-id`,
    });
  }
}
