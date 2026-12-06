/**
 * MMO-57: CDK wiring for owned GET/PUT /characters/{id}.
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

  it('keeps the internal save key on the characters-save lambda', () => {
    const template = createDevTemplate();
    template.hasResourceProperties('AWS::Lambda::Function', {
      FunctionName: 'mmo-dev-characters-save',
      Environment: {
        Variables: Match.objectLike({
          INTERNAL_SAVE_API_KEY: Match.anyValue(),
          GAME_JWT_SECRET_ARN: Match.anyValue(),
          FIREBASE_SECRET_ARN: Match.anyValue(),
          TABLE_NAME: Match.anyValue(),
        }),
      },
    });
  });

  it('does not embed a real API key value or log-related token env names', () => {
    const template = createDevTemplate();
    const json = JSON.stringify(template.toJSON());
    expect(json).not.toMatch(/AKIA[0-9A-Z]{16}/);
    expect(json).not.toContain('ZONE_TICKET_SECRET":');
  });
});
