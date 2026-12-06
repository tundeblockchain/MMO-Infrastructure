/**
 * MMO-58: CDK wiring for the ZoneServer LiteNetLib connect-key secret.
 *
 * This repo has no ZoneServer ECS/task deployment. The secret is defined
 * here so a future task role can be granted read-only access and inject
 * ZONE_CONNECT_KEY_JSON. API Lambdas must not receive the grant or the env.
 */

import * as cdk from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { MmoStage } from '../lib/mmo-stage';

const ENV = { account: '000000000000', region: 'eu-west-2' };

function createTemplates(stageName: 'dev' | 'prod'): { data: Template; api: Template } {
  const app = new cdk.App();
  const stage = new MmoStage(app, stageName === 'dev' ? 'Dev' : 'Prod', {
    env: ENV,
    stageName,
  });
  return {
    data: Template.fromStack(stage.dataStack),
    api: Template.fromStack(stage.apiStack),
  };
}

function actionList(statement: { Action?: string | string[] }): string[] {
  if (Array.isArray(statement.Action)) {
    return statement.Action;
  }
  return statement.Action ? [statement.Action] : [];
}

function allPolicyStatements(
  template: Template
): Array<{ Action?: string | string[]; Resource?: unknown; Effect?: string }> {
  const policies = template.findResources('AWS::IAM::Policy');
  const roles = template.findResources('AWS::IAM::Role');
  const statements: Array<{ Action?: string | string[]; Resource?: unknown; Effect?: string }> = [];

  for (const resource of [...Object.values(policies), ...Object.values(roles)]) {
    const inline =
      (
        resource as {
          Properties?: {
            PolicyDocument?: {
              Statement?: Array<{ Action?: string | string[]; Resource?: unknown; Effect?: string }>;
            };
            Policies?: Array<{
              PolicyDocument?: {
                Statement?: Array<{ Action?: string | string[]; Resource?: unknown; Effect?: string }>;
              };
            }>;
          };
        }
      ).Properties ?? {};
    if (inline.PolicyDocument?.Statement) {
      statements.push(...inline.PolicyDocument.Statement);
    }
    for (const policy of inline.Policies ?? []) {
      if (policy.PolicyDocument?.Statement) {
        statements.push(...policy.PolicyDocument.Statement);
      }
    }
  }

  return statements;
}

describe('MMO-58: ZoneServer connect-key secret', () => {
  it('creates a generated Secrets Manager secret named mmo-{stage}/zoneserver-connect-key', () => {
    const { data } = createTemplates('dev');
    data.hasResourceProperties('AWS::SecretsManager::Secret', {
      Name: 'mmo-dev/zoneserver-connect-key',
      GenerateSecretString: {
        SecretStringTemplate: '{}',
        GenerateStringKey: 'secret',
        PasswordLength: 64,
        ExcludePunctuation: true,
      },
    });

    const outputs = data.findOutputs('ZoneServerConnectKeySecretName');
    expect(Object.keys(outputs).length).toBeGreaterThan(0);
    const output = Object.values(outputs)[0] as { Value?: string; Export?: { Name?: string } };
    expect(output.Value).toBe('mmo-dev/zoneserver-connect-key');
    expect(output.Export?.Name).toBe('mmo-dev-zoneserver-connect-key-secret-name');
    expect(JSON.stringify(data.toJSON())).not.toMatch(/AKIA[0-9A-Z]{16}/);
  });

  it('generates the prod secret name without embedding a plaintext value', () => {
    const { data } = createTemplates('prod');
    data.hasResourceProperties('AWS::SecretsManager::Secret', {
      Name: 'mmo-prod/zoneserver-connect-key',
      GenerateSecretString: Match.objectLike({
        GenerateStringKey: 'secret',
        SecretStringTemplate: '{}',
      }),
    });
    const outputs = data.findOutputs('ZoneServerConnectKeySecretName');
    const output = Object.values(outputs)[0] as { Value?: string };
    expect(output.Value).toBe('mmo-prod/zoneserver-connect-key');
  });

  it('does not inject ZONE_CONNECT_KEY or ZONE_CONNECT_KEY_JSON on any Lambda', () => {
    const { data, api } = createTemplates('dev');
    const combined = JSON.stringify(data.toJSON()) + JSON.stringify(api.toJSON());
    expect(combined).not.toContain('"ZONE_CONNECT_KEY"');
    expect(combined).not.toContain('"ZONE_CONNECT_KEY_JSON"');
    expect(combined).not.toMatch(/"secret":\s*"[A-Za-z0-9]{16,}"/);

    const functions = api.findResources('AWS::Lambda::Function');
    expect(Object.keys(functions).length).toBeGreaterThan(0);
    for (const resource of Object.values(functions) as Array<{
      Properties?: { Environment?: { Variables?: Record<string, unknown> } };
    }>) {
      const env = resource.Properties?.Environment?.Variables ?? {};
      expect(env.ZONE_CONNECT_KEY).toBeUndefined();
      expect(env.ZONE_CONNECT_KEY_JSON).toBeUndefined();
    }
  });

  it('does not grant any Lambda or API role read access to the connect-key secret', () => {
    const { api } = createTemplates('dev');
    const statements = allPolicyStatements(api);
    const connectKeyStatements = statements.filter((statement) =>
      JSON.stringify(statement.Resource ?? '').includes('ZoneServerConnectKeySecret')
    );
    expect(connectKeyStatements).toEqual([]);

    const secretActions = statements.filter((statement) =>
      actionList(statement).some((action) => action.startsWith('secretsmanager:'))
    );
    for (const statement of secretActions) {
      expect(JSON.stringify(statement.Resource ?? '')).not.toContain('ZoneServerConnectKeySecret');
    }
  });

  it('does not grant put/update/delete on the connect-key secret in the data stack', () => {
    const { data } = createTemplates('dev');
    const statements = allPolicyStatements(data);
    const connectKeyStatements = statements.filter((statement) =>
      JSON.stringify(statement.Resource ?? '').includes('ZoneServerConnectKeySecret')
    );
    expect(connectKeyStatements).toEqual([]);
  });
});
