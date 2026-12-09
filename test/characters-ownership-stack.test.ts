/**
 * MMO-57 / MMO-64: CDK wiring for owned GET/PUT /characters/{id}.
 */

import * as cdk from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { MmoStage } from '../lib/mmo-stage';

const ENV = { account: '000000000000', region: 'eu-west-2' };

function createDevTemplate(): Template {
  const app = new cdk.App();
  const stage = new MmoStage(app, 'Dev', { env: ENV, stageName: 'dev' });
  return Template.fromStack(stage.apiStack);
}

function charactersSaveEnv(template: Template): Record<string, unknown> {
  const functions = template.findResources('AWS::Lambda::Function');
  const saveFn = Object.values(functions).find(
    (resource) =>
      (resource as { Properties?: { FunctionName?: string } }).Properties?.FunctionName ===
      'mmo-dev-characters-save'
  ) as { Properties?: { Environment?: { Variables?: Record<string, unknown> } } };
  expect(saveFn).toBeDefined();
  return saveFn.Properties?.Environment?.Variables ?? {};
}

describe('MMO-57 character ownership routes', () => {
  it('routes GET and PUT /characters/{characterId} to the save lambda', () => {
    const template = createDevTemplate();
    template.hasResourceProperties('AWS::ApiGatewayV2::Route', {
      RouteKey: 'GET /characters/{characterId}',
    });
    template.hasResourceProperties('AWS::ApiGatewayV2::Route', {
      RouteKey: 'PUT /characters/{characterId}',
    });
    template.hasResourceProperties('AWS::ApiGatewayV2::Route', {
      RouteKey: 'POST /characters/{characterId}/enter',
    });
  });

  it('passes only the secret ARN to characters-save (MMO-64)', () => {
    const template = createDevTemplate();
    template.hasResourceProperties('AWS::Lambda::Function', {
      FunctionName: 'mmo-dev-characters-save',
      Environment: {
        Variables: Match.objectLike({
          INTERNAL_SAVE_API_SECRET_ARN: Match.anyValue(),
          GAME_JWT_SECRET_ARN: Match.anyValue(),
          FIREBASE_SECRET_ARN: Match.anyValue(),
          TABLE_NAME: Match.anyValue(),
        }),
      },
    });

    const env = charactersSaveEnv(template);
    expect(env.INTERNAL_SAVE_API_KEY).toBeUndefined();
    expect(env.INTERNAL_SAVE_API_SECRET_ARN).toBeDefined();

    const envJson = JSON.stringify(env);
    expect(envJson).not.toContain('resolve:secretsmanager');
    expect(envJson).not.toMatch(/SecretString:apiKey/);
    expect(envJson).not.toContain('unsafeUnwrap');
  });

  it('grants characters-save read-only access to the internal save secret', () => {
    const template = createDevTemplate();
    const policies = template.findResources('AWS::IAM::Policy');
    const policy = Object.entries(policies).find(([logicalId]) =>
      logicalId.startsWith('CharactersSaveFnServiceRoleDefaultPolicy')
    );
    expect(policy).toBeDefined();
    const statements =
      (
        policy?.[1] as {
          Properties?: {
            PolicyDocument?: {
              Statement?: Array<{ Action?: string | string[]; Resource?: unknown }>;
            };
          };
        }
      ).Properties?.PolicyDocument?.Statement ?? [];

    const secretStatements = statements.filter((statement) => {
      const resource = JSON.stringify(statement.Resource ?? '');
      return (
        resource.includes('InternalSaveApiKey') || resource.includes('internal-save-api-key')
      );
    });
    expect(secretStatements.length).toBeGreaterThan(0);
    for (const statement of secretStatements) {
      const actions = Array.isArray(statement.Action)
        ? statement.Action
        : statement.Action
          ? [statement.Action]
          : [];
      expect(actions).toEqual(
        expect.arrayContaining(['secretsmanager:GetSecretValue', 'secretsmanager:DescribeSecret'])
      );
      expect(actions).not.toContain('secretsmanager:PutSecretValue');
      expect(actions).not.toContain('secretsmanager:UpdateSecret');
      expect(actions).not.toContain('secretsmanager:DeleteSecret');
    }
  });

  it('does not embed a real API key value or log-related token env names', () => {
    const template = createDevTemplate();
    const json = JSON.stringify(template.toJSON());
    expect(json).not.toMatch(/AKIA[0-9A-Z]{16}/);
    expect(json).not.toContain('ZONE_TICKET_SECRET":');
    expect(json).not.toContain('"INTERNAL_SAVE_API_KEY"');
    expect(json).not.toContain('resolve:secretsmanager');
  });
});
