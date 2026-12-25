/**
 * MMO-57: GET/PUT /characters/{id} ownership.
 *
 * ZoneServer S2S (MMO PR 10): X-Internal-Api-Key + GET ?accountId= / PUT body
 * accountId (ticket uid). PUT is S2S-only; a player JWT cannot PUT (401).
 * GET still accepts a player JWT. Name is immutable on PUT. Cross-user
 * GET/PUT is 403 and the item is unchanged. Missing key → 401.
 */

import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import { ConditionalCheckFailedException } from '@aws-sdk/client-dynamodb';
import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { mockClient } from 'aws-sdk-client-mock';
import type { APIGatewayProxyEventV2 } from 'aws-lambda';

process.env.TABLE_NAME = 'test-game';
process.env.INTERNAL_SAVE_API_SECRET_ARN = 'test-internal-save-api-secret';

jest.mock('../lambdas/shared/auth', () => {
  const actual = jest.requireActual('../lambdas/shared/auth') as typeof import('../lambdas/shared/auth');
  return {
    ...actual,
    verifyFirebaseIdToken: jest.fn(),
    verifyGameSessionToken: jest.fn(),
  };
});

import { verifyFirebaseIdToken, verifyGameSessionToken } from '../lambdas/shared/auth';
import {
  handler,
  resetInternalSaveApiKeyCache,
} from '../lambdas/characters-save/handler';
import { timingSafeEqualString } from '../lambdas/shared/http';
import {
  DEFAULT_CHARACTER_STATS,
  MAX_INVENTORY_ENTRIES,
  normalizeInventory,
} from '../lambdas/shared/models';

const ddbMock = mockClient(DynamoDBDocumentClient);
const secretsMock = mockClient(SecretsManagerClient);

const mockVerifyFirebaseIdToken = verifyFirebaseIdToken as jest.MockedFunction<
  typeof verifyFirebaseIdToken
>;
const mockVerifyGameSessionToken = verifyGameSessionToken as jest.MockedFunction<
  typeof verifyGameSessionToken
>;

const OWNER_UID = 'firebase-owner-uid';
const ATTACKER_UID = 'firebase-attacker-uid';
const CHARACTER_ID = '11111111-2222-4333-8444-555555555555';
const INTERNAL_KEY = 'test-internal-save-key';
const TABLE_NAME = 'test-game';
const TEST_SECRET_ID = 'test-internal-save-api-secret';

function characterItem(accountId: string, overrides: Record<string, unknown> = {}) {
  const now = '2024-01-01T00:00:00.000Z';
  return {
    PK: `ACCOUNT#${accountId}`,
    SK: `CHAR#${CHARACTER_ID}`,
    GSI1PK: 'NAME#hero',
    GSI1SK: `ACCOUNT#${accountId}`,
    characterId: CHARACTER_ID,
    accountId,
    name: 'Hero',
    ...DEFAULT_CHARACTER_STATS,
    hp: 80,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function storeKey(pk: string, sk: string): string {
  return `${pk}|${sk}`;
}

function createMockEvent(
  method: 'GET' | 'PUT',
  options?: {
    characterId?: string;
    body?: unknown;
    rawBody?: string;
    headers?: Record<string, string>;
    authorization?: string;
    query?: Record<string, string>;
  }
): APIGatewayProxyEventV2 {
  const characterId = options?.characterId ?? CHARACTER_ID;
  const path = `/characters/${characterId}`;
  const query = options?.query ?? {};
  const rawQueryString = new URLSearchParams(query).toString();
  return {
    version: '2.0',
    routeKey: `${method} /characters/{characterId}`,
    rawPath: path,
    rawQueryString,
    headers: {
      ...(options?.authorization ? { authorization: options.authorization } : {}),
      ...(options?.headers ?? {}),
    },
    queryStringParameters: Object.keys(query).length > 0 ? query : undefined,
    pathParameters: { characterId },
    body:
      options?.rawBody ??
      (options?.body !== undefined ? JSON.stringify(options.body) : undefined),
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
      routeKey: `${method} /characters/{characterId}`,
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

function parseResponse(result: unknown): { statusCode: number; body: Record<string, unknown> } {
  const response = result as { statusCode: number; body: string };
  return {
    statusCode: response.statusCode,
    body: JSON.parse(response.body) as Record<string, unknown>,
  };
}

function installInMemoryStore(initialItems: Array<Record<string, unknown>>): Map<string, Record<string, unknown>> {
  const store = new Map<string, Record<string, unknown>>();
  for (const item of initialItems) {
    store.set(storeKey(item.PK as string, item.SK as string), { ...item });
  }

  ddbMock.on(GetCommand).callsFake((input) => {
    const item = store.get(storeKey(input.Key.PK as string, input.Key.SK as string));
    return { Item: item ? { ...item } : undefined };
  });

  ddbMock.on(PutCommand).callsFake((input) => {
    const pk = input.Item?.PK as string;
    const sk = input.Item?.SK as string;
    const existing = store.get(storeKey(pk, sk));
    const condition = input.ConditionExpression ?? '';
    if (condition.includes('attribute_exists')) {
      const expectedUid = input.ExpressionAttributeValues?.[':uid'];
      if (!existing || existing.accountId !== expectedUid) {
        throw new ConditionalCheckFailedException({
          message: 'The conditional request failed',
          $metadata: {},
        });
      }
    }
    store.set(storeKey(pk, sk), { ...(input.Item as Record<string, unknown>) });
    return {};
  });

  ddbMock.on(UpdateCommand).callsFake((input) => {
    const pk = input.Key?.PK as string;
    const sk = input.Key?.SK as string;
    const existing = store.get(storeKey(pk, sk));
    const condition = input.ConditionExpression ?? '';
    const values = input.ExpressionAttributeValues ?? {};
    if (condition.includes('attribute_exists') && !existing) {
      throw new ConditionalCheckFailedException({
        message: 'The conditional request failed',
        $metadata: {},
      });
    }
    if (condition.includes('accountId = :uid') && existing?.accountId !== values[':uid']) {
      throw new ConditionalCheckFailedException({
        message: 'The conditional request failed',
        $metadata: {},
      });
    }
    if (condition.includes('#updatedAt = :expectedUpdatedAt')) {
      if (existing?.updatedAt !== values[':expectedUpdatedAt']) {
        throw new ConditionalCheckFailedException({
          message: 'The conditional request failed',
          $metadata: {},
        });
      }
    }
    if (condition.includes('attribute_not_exists(#updatedAt)')) {
      if (existing && existing.updatedAt !== undefined && existing.updatedAt !== null) {
        throw new ConditionalCheckFailedException({
          message: 'The conditional request failed',
          $metadata: {},
        });
      }
    }
    const next = { ...(existing ?? {}) };
    if (':inventory' in values) {
      next.inventory = values[':inventory'];
    }
    if (':updatedAt' in values) {
      next.updatedAt = values[':updatedAt'];
    }
    store.set(storeKey(pk, sk), next);
    return { Attributes: { ...next } };
  });

  return store;
}

describe('timingSafeEqualString', () => {
  it('accepts equal secrets and rejects mismatches without throwing', () => {
    expect(timingSafeEqualString(INTERNAL_KEY, INTERNAL_KEY)).toBe(true);
    expect(timingSafeEqualString(INTERNAL_KEY, 'xxxx-internal-save-key')).toBe(false);
    expect(timingSafeEqualString(INTERNAL_KEY, 'short')).toBe(false);
    expect(timingSafeEqualString('', INTERNAL_KEY)).toBe(false);
  });
});

function mockInternalSaveSecret(apiKey: string = INTERNAL_KEY): void {
  secretsMock.on(GetSecretValueCommand).resolves({
    SecretString: JSON.stringify({ apiKey }),
  });
}

describe('MMO-57 characters-save ownership', () => {
  beforeAll(() => {
    process.env.TABLE_NAME = TABLE_NAME;
    process.env.INTERNAL_SAVE_API_SECRET_ARN = TEST_SECRET_ID;
  });

  beforeEach(() => {
    ddbMock.reset();
    secretsMock.reset();
    resetInternalSaveApiKeyCache();
    jest.clearAllMocks();
    mockVerifyFirebaseIdToken.mockReset();
    mockVerifyGameSessionToken.mockReset();
    process.env.INTERNAL_SAVE_API_SECRET_ARN = TEST_SECRET_ID;
    delete process.env.INTERNAL_SAVE_API_KEY_CACHE_TTL_MS;
    delete process.env.DEV_STARTER_INVENTORY;
    delete process.env.STAGE_NAME;
    mockInternalSaveSecret();
    mockVerifyGameSessionToken.mockRejectedValue(new Error('not a game jwt'));
    mockVerifyFirebaseIdToken.mockRejectedValue(new Error('not a firebase token'));
    jest.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('internal GET/PUT cross-user rejects', () => {
    it('rejects GET ?accountId= of another user with 403', async () => {
      const original = characterItem(OWNER_UID, { hp: 80 });
      const store = installInMemoryStore([original]);

      const result = await handler(
        createMockEvent('GET', {
          headers: { 'x-internal-api-key': INTERNAL_KEY },
          query: { accountId: ATTACKER_UID },
        }),
        {} as never,
        {} as never
      );

      const response = parseResponse(result);
      expect(response.statusCode).toBe(403);
      expect(response.body.error).toBe('Character is not owned by this account');
      expect(store.get(storeKey(`ACCOUNT#${OWNER_UID}`, `CHAR#${CHARACTER_ID}`))).toEqual(
        original
      );
    });

    it('rejects PUT body.accountId of another user with 403 and does not write', async () => {
      const original = characterItem(OWNER_UID, { hp: 80, money: 42 });
      const store = installInMemoryStore([original]);

      const result = await handler(
        createMockEvent('PUT', {
          headers: { 'x-internal-api-key': INTERNAL_KEY },
          body: {
            accountId: ATTACKER_UID,
            characterId: CHARACTER_ID,
            hp: 1,
            money: 0,
            name: 'Stolen',
          },
        }),
        {} as never,
        {} as never
      );

      const response = parseResponse(result);
      expect(response.statusCode).toBe(403);
      expect(response.body.error).toBe('Character is not owned by this account');
      expect(ddbMock.commandCalls(PutCommand)).toHaveLength(0);
      expect(store.get(storeKey(`ACCOUNT#${OWNER_UID}`, `CHAR#${CHARACTER_ID}`))).toEqual(
        original
      );
    });
  });

  describe('internal GET/PUT owner succeeds', () => {
    it('loads GET ?accountId= when it matches the stored owner', async () => {
      installInMemoryStore([characterItem(OWNER_UID, { hp: 80, name: 'Hero' })]);

      const result = await handler(
        createMockEvent('GET', {
          headers: { 'x-internal-api-key': INTERNAL_KEY },
          query: { accountId: OWNER_UID },
        }),
        {} as never,
        {} as never
      );

      const response = parseResponse(result);
      expect(response.statusCode).toBe(200);
      expect((response.body.character as { accountId: string; hp: number }).accountId).toBe(
        OWNER_UID
      );
      expect((response.body.character as { hp: number }).hp).toBe(80);
    });

    it('saves PUT when body.accountId matches and does not reassign the owner', async () => {
      const original = characterItem(OWNER_UID, { hp: 80, money: 42 });
      const store = installInMemoryStore([original]);

      const result = await handler(
        createMockEvent('PUT', {
          headers: { 'x-internal-api-key': INTERNAL_KEY },
          body: {
            accountId: OWNER_UID,
            characterId: '00000000-0000-4000-8000-000000000099',
            PK: `ACCOUNT#${ATTACKER_UID}`,
            hp: 55,
            x: 12,
            classId: 'ranger',
          },
        }),
        {} as never,
        {} as never
      );

      const response = parseResponse(result);
      expect(response.statusCode).toBe(200);
      const character = response.body.character as {
        accountId: string;
        characterId: string;
        hp: number;
      };
      expect(character.accountId).toBe(OWNER_UID);
      expect(character.characterId).toBe(CHARACTER_ID);
      expect(character.hp).toBe(55);

      const put = ddbMock.commandCalls(PutCommand)[0]?.args[0].input;
      expect(put.ConditionExpression).toBe(
        'attribute_exists(PK) AND attribute_exists(SK) AND accountId = :uid'
      );
      expect(put.ExpressionAttributeValues).toEqual({ ':uid': OWNER_UID });
      expect(put.Item?.accountId).toBe(OWNER_UID);
      expect(put.Item?.PK).toBe(`ACCOUNT#${OWNER_UID}`);
      expect(put.Item?.classId).toBe('ranger');
      expect(put.TableName).toBe(TABLE_NAME);

      const stored = store.get(storeKey(`ACCOUNT#${OWNER_UID}`, `CHAR#${CHARACTER_ID}`));
      expect(stored?.accountId).toBe(OWNER_UID);
      expect(stored?.hp).toBe(55);
      expect(stored?.money).toBe(42);
      expect(store.has(storeKey(`ACCOUNT#${ATTACKER_UID}`, `CHAR#${CHARACTER_ID}`))).toBe(
        false
      );
    });

    it('ignores body name so GSI1PK is not rewritten', async () => {
      const original = characterItem(OWNER_UID, { name: 'Hero', GSI1PK: 'NAME#hero' });
      const store = installInMemoryStore([original]);

      const result = await handler(
        createMockEvent('PUT', {
          headers: { 'x-internal-api-key': INTERNAL_KEY },
          body: {
            accountId: OWNER_UID,
            name: 'HackedName',
            hp: 60,
          },
        }),
        {} as never,
        {} as never
      );

      const response = parseResponse(result);
      expect(response.statusCode).toBe(200);
      expect((response.body.character as { name: string; hp: number }).name).toBe('Hero');
      expect((response.body.character as { hp: number }).hp).toBe(60);

      const put = ddbMock.commandCalls(PutCommand)[0]?.args[0].input;
      expect(put.Item?.name).toBe('Hero');
      expect(put.Item?.GSI1PK).toBe('NAME#hero');
      expect(store.get(storeKey(`ACCOUNT#${OWNER_UID}`, `CHAR#${CHARACTER_ID}`))?.name).toBe(
        'Hero'
      );
    });
  });

  describe('player JWT cannot PUT; GET still uses the token uid', () => {
    it('returns 401 when a player JWT tries to PUT, and does not write', async () => {
      const original = characterItem(OWNER_UID, { hp: 80, level: 3 });
      const store = installInMemoryStore([original]);

      const result = await handler(
        createMockEvent('PUT', {
          authorization: 'Bearer owner-token',
          body: { accountId: OWNER_UID, hp: 1, level: 99, name: 'Hacked' },
        }),
        {} as never,
        {} as never
      );

      const response = parseResponse(result);
      expect(response.statusCode).toBe(401);
      expect(response.body.error).toBe('X-Internal-Api-Key is required');
      expect(ddbMock.commandCalls(PutCommand)).toHaveLength(0);
      expect(mockVerifyFirebaseIdToken).not.toHaveBeenCalled();
      expect(store.get(storeKey(`ACCOUNT#${OWNER_UID}`, `CHAR#${CHARACTER_ID}`))).toEqual(
        original
      );
    });

    it('returns 401 when a game session JWT tries to PUT', async () => {
      const original = characterItem(OWNER_UID);
      installInMemoryStore([original]);

      const result = await handler(
        createMockEvent('PUT', {
          authorization: 'Bearer game-jwt',
          body: { accountId: OWNER_UID, hp: 90 },
        }),
        {} as never,
        {} as never
      );

      expect(parseResponse(result).statusCode).toBe(401);
      expect(ddbMock.commandCalls(PutCommand)).toHaveLength(0);
      expect(mockVerifyGameSessionToken).not.toHaveBeenCalled();
    });

    it('loads GET with a verified Firebase ID token', async () => {
      installInMemoryStore([characterItem(OWNER_UID, { hp: 80 })]);
      mockVerifyFirebaseIdToken.mockResolvedValueOnce(decodedFirebase(OWNER_UID));

      const result = await handler(
        createMockEvent('GET', { authorization: 'Bearer owner-token' }),
        {} as never,
        {} as never
      );

      const response = parseResponse(result);
      expect(response.statusCode).toBe(200);
      expect((response.body.character as { accountId: string }).accountId).toBe(OWNER_UID);
      expect(mockVerifyFirebaseIdToken).toHaveBeenCalled();
    });

    it('ignores query accountId on the JWT GET path', async () => {
      installInMemoryStore([characterItem(OWNER_UID)]);
      mockVerifyFirebaseIdToken.mockResolvedValueOnce(decodedFirebase(ATTACKER_UID));

      const result = await handler(
        createMockEvent('GET', {
          authorization: 'Bearer attacker-token',
          query: { accountId: OWNER_UID },
        }),
        {} as never,
        {} as never
      );

      expect(parseResponse(result).statusCode).toBe(403);
    });

    it('loads GET with a verified game session JWT', async () => {
      installInMemoryStore([characterItem(OWNER_UID, { hp: 80 })]);
      mockVerifyGameSessionToken.mockResolvedValueOnce({
        sub: OWNER_UID,
        accountId: OWNER_UID,
        characterId: CHARACTER_ID,
        stage: 'dev',
      });

      const result = await handler(
        createMockEvent('GET', { authorization: 'Bearer game-jwt' }),
        {} as never,
        {} as never
      );

      expect(parseResponse(result).statusCode).toBe(200);
      expect(mockVerifyFirebaseIdToken).not.toHaveBeenCalled();
    });
  });

  describe('internal key', () => {
    it('returns 401 when the internal API key is missing', async () => {
      const result = await handler(
        createMockEvent('GET', { query: { accountId: OWNER_UID } }),
        {} as never,
        {} as never
      );
      expect(parseResponse(result).statusCode).toBe(401);
      expect(ddbMock.commandCalls(GetCommand)).toHaveLength(0);
    });

    it('returns 401 when the internal API key is wrong', async () => {
      const result = await handler(
        createMockEvent('PUT', {
          headers: {
            'x-internal-api-key': 'wrong-key',
          },
          body: { accountId: OWNER_UID, hp: 1 },
        }),
        {} as never,
        {} as never
      );

      expect(parseResponse(result).statusCode).toBe(401);
      expect(ddbMock.commandCalls(PutCommand)).toHaveLength(0);
    });

    it('returns 500 and does not write when the secret ARN is missing', async () => {
      delete process.env.INTERNAL_SAVE_API_SECRET_ARN;
      const original = characterItem(OWNER_UID);
      installInMemoryStore([original]);

      const result = await handler(
        createMockEvent('PUT', {
          headers: { 'x-internal-api-key': INTERNAL_KEY },
          body: { accountId: OWNER_UID, hp: 1 },
        }),
        {} as never,
        {} as never
      );
      expect(parseResponse(result).statusCode).toBe(500);
      expect(ddbMock.commandCalls(PutCommand)).toHaveLength(0);
    });

    it('returns 500 and does not write when Secrets Manager fetch fails', async () => {
      secretsMock.on(GetSecretValueCommand).rejects(new Error('secrets manager unavailable'));
      const original = characterItem(OWNER_UID, { hp: 80 });
      const store = installInMemoryStore([original]);

      const result = await handler(
        createMockEvent('PUT', {
          headers: { 'x-internal-api-key': INTERNAL_KEY },
          body: { accountId: OWNER_UID, hp: 1 },
        }),
        {} as never,
        {} as never
      );

      expect(parseResponse(result).statusCode).toBe(500);
      expect(ddbMock.commandCalls(PutCommand)).toHaveLength(0);
      expect(store.get(storeKey(`ACCOUNT#${OWNER_UID}`, `CHAR#${CHARACTER_ID}`))).toEqual(
        original
      );
    });

    it('returns 500 and does not write when the secret has no apiKey', async () => {
      secretsMock.on(GetSecretValueCommand).resolves({
        SecretString: JSON.stringify({}),
      });

      const result = await handler(
        createMockEvent('PUT', {
          headers: { 'x-internal-api-key': INTERNAL_KEY },
          body: { accountId: OWNER_UID, hp: 1 },
        }),
        {} as never,
        {} as never
      );

      expect(parseResponse(result).statusCode).toBe(500);
      expect(ddbMock.commandCalls(PutCommand)).toHaveLength(0);
    });

    it('caches the apiKey from Secrets Manager across requests', async () => {
      installInMemoryStore([characterItem(OWNER_UID, { hp: 80 })]);

      await handler(
        createMockEvent('GET', {
          headers: { 'x-internal-api-key': INTERNAL_KEY },
          query: { accountId: OWNER_UID },
        }),
        {} as never,
        {} as never
      );
      await handler(
        createMockEvent('GET', {
          headers: { 'x-internal-api-key': INTERNAL_KEY },
          query: { accountId: OWNER_UID },
        }),
        {} as never,
        {} as never
      );

      expect(secretsMock.commandCalls(GetSecretValueCommand)).toHaveLength(1);
    });

    it('refetches the apiKey after the cache TTL so a rotated key is picked up', async () => {
      installInMemoryStore([characterItem(OWNER_UID, { hp: 80 })]);
      const nowSpy = jest.spyOn(Date, 'now');
      process.env.INTERNAL_SAVE_API_KEY_CACHE_TTL_MS = '60';

      try {
        nowSpy.mockReturnValue(1_000);

        const first = await handler(
          createMockEvent('GET', {
            headers: { 'x-internal-api-key': INTERNAL_KEY },
            query: { accountId: OWNER_UID },
          }),
          {} as never,
          {} as never
        );
        expect(parseResponse(first).statusCode).toBe(200);

        secretsMock.reset();
        secretsMock.on(GetSecretValueCommand).resolves({
          SecretString: JSON.stringify({ apiKey: 'rotated-internal-save-key' }),
        });
        nowSpy.mockReturnValue(1_000 + 61);

        const stale = await handler(
          createMockEvent('GET', {
            headers: { 'x-internal-api-key': INTERNAL_KEY },
            query: { accountId: OWNER_UID },
          }),
          {} as never,
          {} as never
        );
        expect(parseResponse(stale).statusCode).toBe(401);

        const rotated = await handler(
          createMockEvent('GET', {
            headers: { 'x-internal-api-key': 'rotated-internal-save-key' },
            query: { accountId: OWNER_UID },
          }),
          {} as never,
          {} as never
        );
        expect(parseResponse(rotated).statusCode).toBe(200);
        expect(secretsMock.commandCalls(GetSecretValueCommand)).toHaveLength(1);
      } finally {
        nowSpy.mockRestore();
        delete process.env.INTERNAL_SAVE_API_KEY_CACHE_TTL_MS;
      }
    });

    it('returns 400 when S2S GET is missing query accountId', async () => {
      const result = await handler(
        createMockEvent('GET', {
          headers: { 'x-internal-api-key': INTERNAL_KEY },
        }),
        {} as never,
        {} as never
      );
      const response = parseResponse(result);
      expect(response.statusCode).toBe(400);
      expect(response.body.error).toBe('accountId query parameter is required');
    });

    it('returns 400 when S2S PUT is missing body accountId', async () => {
      const result = await handler(
        createMockEvent('PUT', {
          headers: { 'x-internal-api-key': INTERNAL_KEY },
          body: { hp: 1 },
        }),
        {} as never,
        {} as never
      );
      const response = parseResponse(result);
      expect(response.statusCode).toBe(400);
      expect(response.body.error).toBe('accountId is required');
    });

    it('returns 403 when DynamoDB conditional check fails; item unchanged', async () => {
      const original = characterItem(OWNER_UID);
      const store = installInMemoryStore([original]);
      ddbMock.on(PutCommand).callsFake(() => {
        throw new ConditionalCheckFailedException({
          message: 'The conditional request failed',
          $metadata: {},
        });
      });

      const result = await handler(
        createMockEvent('PUT', {
          headers: { 'x-internal-api-key': INTERNAL_KEY },
          body: { accountId: OWNER_UID, hp: 10 },
        }),
        {} as never,
        {} as never
      );

      const response = parseResponse(result);
      expect(response.statusCode).toBe(403);
      expect(store.get(storeKey(`ACCOUNT#${OWNER_UID}`, `CHAR#${CHARACTER_ID}`))).toEqual(
        original
      );
    });
  });
});

describe('Character inventory (MMO-83)', () => {
  beforeAll(() => {
    process.env.TABLE_NAME = TABLE_NAME;
    process.env.INTERNAL_SAVE_API_SECRET_ARN = TEST_SECRET_ID;
  });

  beforeEach(() => {
    ddbMock.reset();
    secretsMock.reset();
    resetInternalSaveApiKeyCache();
    jest.clearAllMocks();
    mockVerifyFirebaseIdToken.mockReset();
    mockVerifyGameSessionToken.mockReset();
    process.env.INTERNAL_SAVE_API_SECRET_ARN = TEST_SECRET_ID;
    mockInternalSaveSecret();
    mockVerifyGameSessionToken.mockRejectedValue(new Error('not a game jwt'));
    mockVerifyFirebaseIdToken.mockRejectedValue(new Error('not a firebase token'));
    jest.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('normalizeInventory turns a missing field into an empty array', () => {
    expect(normalizeInventory(undefined)).toEqual([]);
    expect(normalizeInventory(null)).toEqual([]);
  });

  it('loads an old CharacterRecord with no inventory as an empty array', async () => {
    const stored: Record<string, unknown> = { ...characterItem(OWNER_UID, { hp: 80 }) };
    delete stored.inventory;
    expect(stored.inventory).toBeUndefined();
    installInMemoryStore([stored]);

    const result = await handler(
      createMockEvent('GET', {
        headers: { 'x-internal-api-key': INTERNAL_KEY },
        query: { accountId: OWNER_UID },
      }),
      {} as never,
      {} as never
    );

    const response = parseResponse(result);
    expect(response.statusCode).toBe(200);
    expect((response.body.character as { inventory: unknown }).inventory).toEqual([]);
  });

  it('round-trips inventory on PUT then GET', async () => {
    const original = characterItem(OWNER_UID, { hp: 80 });
    const store = installInMemoryStore([original]);
    const inventory = [
      { itemId: 'iron_shard', quantity: 4 },
      { itemId: 'aether_crystal', quantity: 1 },
    ];

    const putResult = await handler(
      createMockEvent('PUT', {
        headers: { 'x-internal-api-key': INTERNAL_KEY },
        body: {
          accountId: OWNER_UID,
          hp: 80,
          inventory,
        },
      }),
      {} as never,
      {} as never
    );
    const putResponse = parseResponse(putResult);
    expect(putResponse.statusCode).toBe(200);
    expect((putResponse.body.character as { inventory: unknown }).inventory).toEqual(inventory);

    const stored = store.get(storeKey(`ACCOUNT#${OWNER_UID}`, `CHAR#${CHARACTER_ID}`));
    expect(stored?.inventory).toEqual(inventory);

    const getResult = await handler(
      createMockEvent('GET', {
        headers: { 'x-internal-api-key': INTERNAL_KEY },
        query: { accountId: OWNER_UID },
      }),
      {} as never,
      {} as never
    );
    const getResponse = parseResponse(getResult);
    expect(getResponse.statusCode).toBe(200);
    expect((getResponse.body.character as { inventory: unknown }).inventory).toEqual(inventory);
  });

  it('rejects empty itemId, non-positive quantity, and oversized inventory', async () => {
    installInMemoryStore([characterItem(OWNER_UID)]);

    const emptyId = await handler(
      createMockEvent('PUT', {
        headers: { 'x-internal-api-key': INTERNAL_KEY },
        body: { accountId: OWNER_UID, inventory: [{ itemId: '', quantity: 1 }] },
      }),
      {} as never,
      {} as never
    );
    expect(parseResponse(emptyId).statusCode).toBe(400);
    expect(parseResponse(emptyId).body.error).toContain('itemId');

    const badQty = await handler(
      createMockEvent('PUT', {
        headers: { 'x-internal-api-key': INTERNAL_KEY },
        body: { accountId: OWNER_UID, inventory: [{ itemId: 'iron_shard', quantity: 0 }] },
      }),
      {} as never,
      {} as never
    );
    expect(parseResponse(badQty).statusCode).toBe(400);
    expect(parseResponse(badQty).body.error).toContain('quantity');

    const tooMany = Array.from({ length: MAX_INVENTORY_ENTRIES + 1 }, (_, i) => ({
      itemId: `item_${i}`,
      quantity: 1,
    }));
    const oversized = await handler(
      createMockEvent('PUT', {
        headers: { 'x-internal-api-key': INTERNAL_KEY },
        body: { accountId: OWNER_UID, inventory: tooMany },
      }),
      {} as never,
      {} as never
    );
    expect(parseResponse(oversized).statusCode).toBe(400);
    expect(parseResponse(oversized).body.error).toContain(String(MAX_INVENTORY_ENTRIES));
  });
});

describe('dev starter inventory backfill on GET (MMO-114)', () => {
  beforeAll(() => {
    process.env.TABLE_NAME = TABLE_NAME;
    process.env.INTERNAL_SAVE_API_SECRET_ARN = TEST_SECRET_ID;
  });

  beforeEach(() => {
    ddbMock.reset();
    secretsMock.reset();
    resetInternalSaveApiKeyCache();
    jest.clearAllMocks();
    mockVerifyFirebaseIdToken.mockReset();
    mockVerifyGameSessionToken.mockReset();
    process.env.INTERNAL_SAVE_API_SECRET_ARN = TEST_SECRET_ID;
    mockInternalSaveSecret();
    mockVerifyGameSessionToken.mockRejectedValue(new Error('not a game jwt'));
    mockVerifyFirebaseIdToken.mockRejectedValue(new Error('not a firebase token'));
    jest.spyOn(console, 'error').mockImplementation(() => {});
    jest.spyOn(console, 'info').mockImplementation(() => {});
  });

  afterEach(() => {
    delete process.env.DEV_STARTER_INVENTORY;
    delete process.env.STAGE_NAME;
    jest.restoreAllMocks();
  });

  async function getOwnedCharacter() {
    return handler(
      createMockEvent('GET', {
        headers: { 'x-internal-api-key': INTERNAL_KEY },
        query: { accountId: OWNER_UID },
      }),
      {} as never,
      {} as never
    );
  }

  it('persists both missing swords on ZoneServer GET in non-prod', async () => {
    process.env.DEV_STARTER_INVENTORY = 'true';
    process.env.STAGE_NAME = 'dev';
    const store = installInMemoryStore([characterItem(OWNER_UID, { inventory: [] })]);

    const response = parseResponse(await getOwnedCharacter());
    expect(response.statusCode).toBe(200);
    const character = response.body.character as {
      inventory: Array<{ itemId: string; quantity: number }>;
    };
    expect(character.inventory).toEqual([
      { itemId: 'vanguard_arming_sword', quantity: 1 },
      { itemId: 'vanguard_greatsword', quantity: 1 },
    ]);

    const stored = store.get(storeKey(`ACCOUNT#${OWNER_UID}`, `CHAR#${CHARACTER_ID}`));
    expect(stored?.inventory).toEqual(character.inventory);
    expect(ddbMock.commandCalls(PutCommand)).toHaveLength(0);
    expect(ddbMock.commandCalls(UpdateCommand)).toHaveLength(1);
    const update = ddbMock.commandCalls(UpdateCommand)[0]?.args[0].input;
    expect(update.UpdateExpression).toContain('#inventory');
    expect(update.ConditionExpression).toContain('#updatedAt = :expectedUpdatedAt');
    expect(update.ExpressionAttributeValues?.[':expectedUpdatedAt']).toBe(
      '2024-01-01T00:00:00.000Z'
    );
    expect(ddbMock.commandCalls(GetCommand)[0]?.args[0].input.ConsistentRead).toBe(true);
    expect(console.info).toHaveBeenCalledWith('granted 2 dev starter items');
  });

  it('adds only the missing sword and does not duplicate on a second GET', async () => {
    process.env.DEV_STARTER_INVENTORY = 'true';
    process.env.STAGE_NAME = 'dev';
    const store = installInMemoryStore([
      characterItem(OWNER_UID, {
        inventory: [
          { itemId: 'iron_shard', quantity: 4 },
          { itemId: 'vanguard_arming_sword', quantity: 1 },
        ],
      }),
    ]);

    const first = parseResponse(await getOwnedCharacter());
    expect(first.statusCode).toBe(200);
    const inventory = (first.body.character as { inventory: unknown }).inventory;
    expect(inventory).toEqual([
      { itemId: 'iron_shard', quantity: 4 },
      { itemId: 'vanguard_arming_sword', quantity: 1 },
      { itemId: 'vanguard_greatsword', quantity: 1 },
    ]);
    expect(console.info).toHaveBeenCalledWith('granted 1 dev starter items');

    jest.mocked(console.info).mockClear();
    const second = parseResponse(await getOwnedCharacter());
    expect((second.body.character as { inventory: unknown }).inventory).toEqual(inventory);
    expect(store.get(storeKey(`ACCOUNT#${OWNER_UID}`, `CHAR#${CHARACTER_ID}`))?.inventory).toEqual(
      inventory
    );
    expect(ddbMock.commandCalls(PutCommand)).toHaveLength(0);
    expect(ddbMock.commandCalls(UpdateCommand)).toHaveLength(1);
    expect(console.info).not.toHaveBeenCalled();
  });

  it('does nothing in prod even if the flag is set', async () => {
    process.env.DEV_STARTER_INVENTORY = 'true';
    process.env.STAGE_NAME = 'prod';
    const original = characterItem(OWNER_UID, { inventory: [] });
    const store = installInMemoryStore([original]);

    const response = parseResponse(await getOwnedCharacter());
    expect(response.statusCode).toBe(200);
    expect((response.body.character as { inventory: unknown }).inventory).toEqual([]);
    expect(ddbMock.commandCalls(PutCommand)).toHaveLength(0);
    expect(ddbMock.commandCalls(UpdateCommand)).toHaveLength(0);
    expect(store.get(storeKey(`ACCOUNT#${OWNER_UID}`, `CHAR#${CHARACTER_ID}`))?.inventory).toEqual(
      []
    );
    expect(console.info).not.toHaveBeenCalled();
  });

  it('retries the merge when a save lands between backfill read and write', async () => {
    process.env.DEV_STARTER_INVENTORY = 'true';
    process.env.STAGE_NAME = 'dev';
    const original = characterItem(OWNER_UID, {
      hp: 80,
      money: 10,
      inventory: [],
      updatedAt: '2024-01-01T00:00:00.000Z',
    });
    const concurrentSave = {
      ...original,
      hp: 55,
      money: 99,
      x: 12,
      inventory: [{ itemId: 'iron_shard', quantity: 4 }],
      updatedAt: '2024-01-01T00:00:01.000Z',
    };
    const store = installInMemoryStore([original]);
    const charKey = storeKey(`ACCOUNT#${OWNER_UID}`, `CHAR#${CHARACTER_ID}`);
    let characterGets = 0;
    ddbMock.on(GetCommand).callsFake((input) => {
      const item = store.get(storeKey(input.Key.PK as string, input.Key.SK as string));
      if (input.Key.SK === `CHAR#${CHARACTER_ID}`) {
        characterGets += 1;
        if (characterGets === 1) {
          const snapshot = item ? { ...item } : undefined;
          store.set(charKey, { ...concurrentSave });
          return { Item: snapshot };
        }
      }
      return { Item: item ? { ...item } : undefined };
    });

    const response = parseResponse(await getOwnedCharacter());
    expect(response.statusCode).toBe(200);
    const character = response.body.character as {
      hp: number;
      money: number;
      x: number;
      inventory: Array<{ itemId: string; quantity: number }>;
    };
    expect(character.hp).toBe(55);
    expect(character.money).toBe(99);
    expect(character.x).toBe(12);
    expect(character.inventory).toEqual([
      { itemId: 'iron_shard', quantity: 4 },
      { itemId: 'vanguard_arming_sword', quantity: 1 },
      { itemId: 'vanguard_greatsword', quantity: 1 },
    ]);

    const stored = store.get(charKey);
    expect(stored?.hp).toBe(55);
    expect(stored?.money).toBe(99);
    expect(stored?.inventory).toEqual(character.inventory);
    expect(ddbMock.commandCalls(PutCommand)).toHaveLength(0);
    expect(ddbMock.commandCalls(UpdateCommand)).toHaveLength(2);
    expect(console.info).toHaveBeenCalledWith('granted 2 dev starter items');
    expect((console.info as jest.Mock).mock.calls.flat().join(' ')).not.toMatch(
      /ACCOUNT#|CHAR#|firebase-|Bearer /
    );
  });

  it('skips the grant and returns the freshest record after a second lost race', async () => {
    process.env.DEV_STARTER_INVENTORY = 'true';
    process.env.STAGE_NAME = 'dev';
    const original = characterItem(OWNER_UID, {
      hp: 80,
      inventory: [],
      updatedAt: '2024-01-01T00:00:00.000Z',
    });
    const afterFirstSave = {
      ...original,
      hp: 40,
      inventory: [{ itemId: 'iron_shard', quantity: 1 }],
      updatedAt: '2024-01-01T00:00:01.000Z',
    };
    const afterSecondSave = {
      ...afterFirstSave,
      hp: 25,
      money: 7,
      inventory: [{ itemId: 'copper_coil', quantity: 2 }],
      updatedAt: '2024-01-01T00:00:02.000Z',
    };
    const store = installInMemoryStore([original]);
    const charKey = storeKey(`ACCOUNT#${OWNER_UID}`, `CHAR#${CHARACTER_ID}`);
    let characterGets = 0;
    ddbMock.on(GetCommand).callsFake((input) => {
      const item = store.get(storeKey(input.Key.PK as string, input.Key.SK as string));
      if (input.Key.SK === `CHAR#${CHARACTER_ID}`) {
        characterGets += 1;
        const snapshot = item ? { ...item } : undefined;
        if (characterGets === 1) {
          store.set(charKey, { ...afterFirstSave });
        } else if (characterGets === 2) {
          store.set(charKey, { ...afterSecondSave });
        }
        return { Item: snapshot };
      }
      return { Item: item ? { ...item } : undefined };
    });

    const response = parseResponse(await getOwnedCharacter());
    expect(response.statusCode).toBe(200);
    const character = response.body.character as {
      hp: number;
      money: number;
      inventory: Array<{ itemId: string; quantity: number }>;
    };
    expect(character.hp).toBe(25);
    expect(character.money).toBe(7);
    expect(character.inventory).toEqual([{ itemId: 'copper_coil', quantity: 2 }]);
    expect(store.get(charKey)?.hp).toBe(25);
    expect(store.get(charKey)?.inventory).toEqual([{ itemId: 'copper_coil', quantity: 2 }]);
    expect(ddbMock.commandCalls(UpdateCommand)).toHaveLength(2);
    expect(console.info).not.toHaveBeenCalled();
  });
});

describe('dev starter inventory merge on PUT (MMO-116)', () => {
  beforeAll(() => {
    process.env.TABLE_NAME = TABLE_NAME;
    process.env.INTERNAL_SAVE_API_SECRET_ARN = TEST_SECRET_ID;
  });

  beforeEach(() => {
    ddbMock.reset();
    secretsMock.reset();
    resetInternalSaveApiKeyCache();
    jest.clearAllMocks();
    mockVerifyFirebaseIdToken.mockReset();
    mockVerifyGameSessionToken.mockReset();
    process.env.INTERNAL_SAVE_API_SECRET_ARN = TEST_SECRET_ID;
    mockInternalSaveSecret();
    mockVerifyGameSessionToken.mockRejectedValue(new Error('not a game jwt'));
    mockVerifyFirebaseIdToken.mockRejectedValue(new Error('not a firebase token'));
    jest.spyOn(console, 'error').mockImplementation(() => {});
    jest.spyOn(console, 'info').mockImplementation(() => {});
  });

  afterEach(() => {
    delete process.env.DEV_STARTER_INVENTORY;
    delete process.env.STAGE_NAME;
    jest.restoreAllMocks();
  });

  async function putOwnedCharacter(body: Record<string, unknown>) {
    return handler(
      createMockEvent('PUT', {
        headers: { 'x-internal-api-key': INTERNAL_KEY },
        body: { accountId: OWNER_UID, ...body },
      }),
      {} as never,
      {} as never
    );
  }

  it('stores both swords when non-prod PUT inventory is empty', async () => {
    process.env.DEV_STARTER_INVENTORY = 'true';
    process.env.STAGE_NAME = 'dev';
    const store = installInMemoryStore([characterItem(OWNER_UID, { inventory: [] })]);

    const response = parseResponse(await putOwnedCharacter({ inventory: [] }));
    expect(response.statusCode).toBe(200);
    const inventory = [
      { itemId: 'vanguard_arming_sword', quantity: 1 },
      { itemId: 'vanguard_greatsword', quantity: 1 },
    ];
    expect((response.body.character as { inventory: unknown }).inventory).toEqual(inventory);
    expect(store.get(storeKey(`ACCOUNT#${OWNER_UID}`, `CHAR#${CHARACTER_ID}`))?.inventory).toEqual(
      inventory
    );
    expect(ddbMock.commandCalls(PutCommand)).toHaveLength(1);
    expect(ddbMock.commandCalls(PutCommand)[0]?.args[0].input.Item?.inventory).toEqual(inventory);
    expect(console.info).toHaveBeenCalledWith('granted 2 dev starter items');
    expect((console.info as jest.Mock).mock.calls.flat().join(' ')).not.toMatch(
      /ACCOUNT#|CHAR#|firebase-|Bearer /
    );
  });

  it('keeps other items and does not duplicate a sword already in the patch', async () => {
    process.env.DEV_STARTER_INVENTORY = 'true';
    process.env.STAGE_NAME = 'dev';
    const store = installInMemoryStore([
      characterItem(OWNER_UID, {
        inventory: [{ itemId: 'vanguard_arming_sword', quantity: 1 }],
      }),
    ]);
    const patchInventory = [
      { itemId: 'iron_shard', quantity: 4 },
      { itemId: 'vanguard_arming_sword', quantity: 1 },
    ];

    const response = parseResponse(await putOwnedCharacter({ inventory: patchInventory }));
    expect(response.statusCode).toBe(200);
    const inventory = [
      { itemId: 'iron_shard', quantity: 4 },
      { itemId: 'vanguard_arming_sword', quantity: 1 },
      { itemId: 'vanguard_greatsword', quantity: 1 },
    ];
    expect((response.body.character as { inventory: unknown }).inventory).toEqual(inventory);
    expect(store.get(storeKey(`ACCOUNT#${OWNER_UID}`, `CHAR#${CHARACTER_ID}`))?.inventory).toEqual(
      inventory
    );
    expect(console.info).toHaveBeenCalledWith('granted 1 dev starter items');
  });

  it('stores an empty inventory in prod even if the flag is set', async () => {
    process.env.DEV_STARTER_INVENTORY = 'true';
    process.env.STAGE_NAME = 'prod';
    const store = installInMemoryStore([characterItem(OWNER_UID, { inventory: [] })]);

    const response = parseResponse(await putOwnedCharacter({ inventory: [] }));
    expect(response.statusCode).toBe(200);
    expect((response.body.character as { inventory: unknown }).inventory).toEqual([]);
    expect(store.get(storeKey(`ACCOUNT#${OWNER_UID}`, `CHAR#${CHARACTER_ID}`))?.inventory).toEqual(
      []
    );
    expect(ddbMock.commandCalls(PutCommand)[0]?.args[0].input.Item?.inventory).toEqual([]);
    expect(console.info).not.toHaveBeenCalled();
  });

  it('omits merge when the PUT body has no inventory field', async () => {
    process.env.DEV_STARTER_INVENTORY = 'true';
    process.env.STAGE_NAME = 'dev';
    const existingInventory = [
      { itemId: 'iron_shard', quantity: 4 },
      { itemId: 'vanguard_arming_sword', quantity: 1 },
      { itemId: 'vanguard_greatsword', quantity: 1 },
    ];
    const store = installInMemoryStore([
      characterItem(OWNER_UID, { hp: 80, inventory: existingInventory }),
    ]);

    const response = parseResponse(await putOwnedCharacter({ hp: 55 }));
    expect(response.statusCode).toBe(200);
    const character = response.body.character as {
      hp: number;
      inventory: unknown;
    };
    expect(character.hp).toBe(55);
    expect(character.inventory).toEqual(existingInventory);
    expect(store.get(storeKey(`ACCOUNT#${OWNER_UID}`, `CHAR#${CHARACTER_ID}`))?.inventory).toEqual(
      existingInventory
    );
    expect(ddbMock.commandCalls(PutCommand)[0]?.args[0].input.Item?.inventory).toEqual(
      existingInventory
    );
    expect(console.info).not.toHaveBeenCalled();
  });
});
