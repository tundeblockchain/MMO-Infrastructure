/**
 * Character list/create/enter — ownership for POST /characters/{id}/enter.
 *
 * Enter loads ACCOUNT#{jwt uid} / CHAR#{id}. Another account's character is
 * 404 (same rule as GET /characters/{id}).
 */

import { DynamoDBDocumentClient, GetCommand, PutCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { mockClient } from 'aws-sdk-client-mock';
import type { APIGatewayProxyEventV2 } from 'aws-lambda';

process.env.TABLE_NAME = 'test-game';

const ddbMock = mockClient(DynamoDBDocumentClient);

jest.mock('../lambdas/shared/auth', () => {
  const actual = jest.requireActual('../lambdas/shared/auth') as typeof import('../lambdas/shared/auth');
  return {
    ...actual,
    verifyFirebaseIdToken: jest.fn(),
    verifyGameSessionToken: jest.fn(),
    issueGameSessionToken: jest.fn(),
  };
});

import {
  issueGameSessionToken,
  verifyFirebaseIdToken,
  verifyGameSessionToken,
} from '../lambdas/shared/auth';
import { handler } from '../lambdas/characters/handler';
import { DEFAULT_CHARACTER_STATS } from '../lambdas/shared/models';

const mockVerifyFirebaseIdToken = verifyFirebaseIdToken as jest.MockedFunction<
  typeof verifyFirebaseIdToken
>;
const mockVerifyGameSessionToken = verifyGameSessionToken as jest.MockedFunction<
  typeof verifyGameSessionToken
>;
const mockIssueGameSessionToken = issueGameSessionToken as jest.MockedFunction<
  typeof issueGameSessionToken
>;

const OWNER_UID = 'firebase-owner-uid';
const ATTACKER_UID = 'firebase-attacker-uid';
const CHARACTER_ID = '11111111-2222-4333-8444-555555555555';

function characterItem(accountId: string) {
  return {
    PK: `ACCOUNT#${accountId}`,
    SK: `CHAR#${CHARACTER_ID}`,
    characterId: CHARACTER_ID,
    accountId,
    name: 'Hero',
    ...DEFAULT_CHARACTER_STATS,
    createdAt: '2024-01-01T00:00:00.000Z',
    updatedAt: '2024-01-01T00:00:00.000Z',
  };
}

function createMockEvent(
  method: string,
  path: string,
  options?: { authorization?: string; body?: unknown }
): APIGatewayProxyEventV2 {
  return {
    version: '2.0',
    routeKey: `${method} ${path}`,
    rawPath: path,
    rawQueryString: '',
    headers: {
      ...(options?.authorization ? { authorization: options.authorization } : {}),
    },
    body: options?.body !== undefined ? JSON.stringify(options.body) : undefined,
    requestContext: {
      accountId: '000000000000',
      apiId: 'api123',
      domainName: 'api.example.com',
      domainPrefix: 'api',
      http: {
        method,
        path,
        protocol: 'HTTP/1.1',
        sourceIp: '127.0.0.1',
        userAgent: 'test',
      },
      requestId: 'req123',
      routeKey: `${method} ${path}`,
      stage: 'test',
      time: '01/Jan/2024:00:00:00 +0000',
      timeEpoch: 1704067200000,
    },
    isBase64Encoded: false,
  };
}

function decodedFirebase(uid: string) {
  return {
    uid,
    aud: 'test-project',
    auth_time: 1704067200,
    exp: 1704153600,
    iat: 1704067200,
    iss: 'https://securetoken.google.com/test-project',
    sub: uid,
  } as never;
}

describe('characters handler ownership (MMO-57)', () => {
  beforeEach(() => {
    ddbMock.reset();
    jest.clearAllMocks();
    mockVerifyGameSessionToken.mockRejectedValue(new Error('not a game jwt'));
    ddbMock.on(PutCommand).resolves({});
    delete process.env.DEV_STARTER_INVENTORY;
    delete process.env.STAGE_NAME;
  });

  it('enters the world when the JWT uid owns the character', async () => {
    mockVerifyFirebaseIdToken.mockResolvedValueOnce(decodedFirebase(OWNER_UID));
    ddbMock.on(GetCommand).callsFake((input) => {
      if (input.Key.SK === 'PROFILE') {
        return { Item: { PK: `ACCOUNT#${OWNER_UID}`, SK: 'PROFILE' } };
      }
      if (
        input.Key.PK === `ACCOUNT#${OWNER_UID}` &&
        input.Key.SK === `CHAR#${CHARACTER_ID}`
      ) {
        return { Item: characterItem(OWNER_UID) };
      }
      return {};
    });
    mockIssueGameSessionToken.mockResolvedValueOnce('game-session-jwt');

    const result = await handler(
      createMockEvent('POST', `/characters/${CHARACTER_ID}/enter`, {
        authorization: 'Bearer owner-token',
      }),
      {} as never,
      {} as never
    );
    const response = result as { statusCode: number; body: string };
    expect(response.statusCode).toBe(200);
    const body = JSON.parse(response.body) as {
      character: { accountId: string };
      gameSessionToken: string;
    };
    expect(body.character.accountId).toBe(OWNER_UID);
    expect(body.gameSessionToken).toBe('game-session-jwt');
    expect(mockIssueGameSessionToken).toHaveBeenCalledWith(OWNER_UID, CHARACTER_ID);
  });

  it('returns 404 when entering another account\'s character', async () => {
    mockVerifyFirebaseIdToken.mockResolvedValueOnce(decodedFirebase(ATTACKER_UID));
    ddbMock.on(GetCommand).callsFake((input) => {
      if (input.Key.SK === 'PROFILE') {
        return { Item: { PK: `ACCOUNT#${ATTACKER_UID}`, SK: 'PROFILE' } };
      }
      if (
        input.Key.PK === `ACCOUNT#${OWNER_UID}` &&
        input.Key.SK === `CHAR#${CHARACTER_ID}`
      ) {
        return { Item: characterItem(OWNER_UID) };
      }
      return {};
    });

    const result = await handler(
      createMockEvent('POST', `/characters/${CHARACTER_ID}/enter`, {
        authorization: 'Bearer attacker-token',
      }),
      {} as never,
      {} as never
    );
    const response = result as { statusCode: number; body: string };
    expect(response.statusCode).toBe(404);
    expect(JSON.parse(response.body)).toEqual({ error: 'Character not found' });
    expect(mockIssueGameSessionToken).not.toHaveBeenCalled();
  });

  it('lists only the authenticated uid partition', async () => {
    mockVerifyFirebaseIdToken.mockResolvedValueOnce(decodedFirebase(OWNER_UID));
    ddbMock.on(GetCommand).resolves({ Item: { PK: `ACCOUNT#${OWNER_UID}`, SK: 'PROFILE' } });
    ddbMock.on(QueryCommand).resolves({
      Items: [
        {
          characterId: CHARACTER_ID,
          name: 'Hero',
          level: 1,
          zoneId: 'zone-1',
        },
      ],
    });

    const result = await handler(
      createMockEvent('GET', '/characters', { authorization: 'Bearer owner-token' }),
      {} as never,
      {} as never
    );
    const response = result as { statusCode: number; body: string };
    expect(response.statusCode).toBe(200);
    const query = ddbMock.commandCalls(QueryCommand)[0]?.args[0].input;
    expect(query.ExpressionAttributeValues).toEqual({
      ':pk': `ACCOUNT#${OWNER_UID}`,
      ':skPrefix': 'CHAR#',
    });
  });
});

describe('characters create starter inventory (MMO-114)', () => {
  beforeEach(() => {
    ddbMock.reset();
    jest.clearAllMocks();
    mockVerifyGameSessionToken.mockRejectedValue(new Error('not a game jwt'));
    mockVerifyFirebaseIdToken.mockResolvedValue(decodedFirebase(OWNER_UID));
    ddbMock.on(GetCommand).resolves({ Item: { PK: `ACCOUNT#${OWNER_UID}`, SK: 'PROFILE' } });
    ddbMock.on(PutCommand).resolves({});
    jest.spyOn(console, 'info').mockImplementation(() => {});
  });

  afterEach(() => {
    delete process.env.DEV_STARTER_INVENTORY;
    delete process.env.STAGE_NAME;
    jest.restoreAllMocks();
  });

  function characterCreatePuts() {
    return ddbMock.commandCalls(PutCommand).filter((call) => {
      const sk = call.args[0].input.Item?.SK;
      return typeof sk === 'string' && sk.startsWith('CHAR#');
    });
  }

  it('seeds both Vanguard swords on a new non-prod character', async () => {
    process.env.DEV_STARTER_INVENTORY = 'true';
    process.env.STAGE_NAME = 'dev';

    const result = await handler(
      createMockEvent('POST', '/characters', {
        authorization: 'Bearer owner-token',
        body: { name: 'Hero' },
      }),
      {} as never,
      {} as never
    );
    const response = result as { statusCode: number; body: string };
    expect(response.statusCode).toBe(201);
    const body = JSON.parse(response.body) as {
      character: { inventory: Array<{ itemId: string; quantity: number }> };
    };
    expect(body.character.inventory).toEqual([
      { itemId: 'vanguard_arming_sword', quantity: 1 },
      { itemId: 'vanguard_greatsword', quantity: 1 },
    ]);

    const put = characterCreatePuts()[0]?.args[0].input;
    expect(put.Item?.inventory).toEqual(body.character.inventory);
    expect(console.info).toHaveBeenCalledWith('granted 2 dev starter items');
    expect((console.info as jest.Mock).mock.calls.flat().join(' ')).not.toMatch(
      /ACCOUNT#|CHAR#|firebase-|Bearer /
    );
  });

  it('creates inventory: [] when the flag is off', async () => {
    process.env.STAGE_NAME = 'dev';

    const result = await handler(
      createMockEvent('POST', '/characters', {
        authorization: 'Bearer owner-token',
        body: { name: 'Hero' },
      }),
      {} as never,
      {} as never
    );
    const response = result as { statusCode: number; body: string };
    expect(response.statusCode).toBe(201);
    const body = JSON.parse(response.body) as { character: { inventory: unknown } };
    expect(body.character.inventory).toEqual([]);
    expect(characterCreatePuts()[0]?.args[0].input.Item?.inventory).toEqual([]);
    expect(console.info).not.toHaveBeenCalled();
  });

  it('creates inventory: [] in prod even if the flag is set', async () => {
    process.env.DEV_STARTER_INVENTORY = 'true';
    process.env.STAGE_NAME = 'prod';

    const result = await handler(
      createMockEvent('POST', '/characters', {
        authorization: 'Bearer owner-token',
        body: { name: 'Hero' },
      }),
      {} as never,
      {} as never
    );
    const response = result as { statusCode: number; body: string };
    expect(response.statusCode).toBe(201);
    const body = JSON.parse(response.body) as { character: { inventory: unknown } };
    expect(body.character.inventory).toEqual([]);
    expect(console.info).not.toHaveBeenCalled();
  });
});
