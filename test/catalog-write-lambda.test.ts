/**
 * Catalog Write Lambda Tests - MMO-7 / MMO-27
 *
 * Tests for authenticated catalog publish API.
 * Tests cover:
 * - Happy path: publish new version with valid Firebase JWT + users-table admin
 * - Auth: reject missing/invalid JWT (401)
 * - Authz: 403 for no users-table row, 403 for player, 201 for admin
 * - Immutability: reject overwrite of published version (409 conflict)
 * - Full replacement: add and remove entries vs a previous version
 * - Validation: invalid catalog type, invalid payload structure, empty data array
 */

import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  TransactWriteCommand,
} from '@aws-sdk/lib-dynamodb';
import {
  ConditionalCheckFailedException,
  TransactionCanceledException,
} from '@aws-sdk/client-dynamodb';
import { mockClient } from 'aws-sdk-client-mock';
import type { APIGatewayProxyEventV2 } from 'aws-lambda';
import { handler } from '../lambdas/catalog-write/handler';

const ddbMock = mockClient(DynamoDBDocumentClient);

jest.mock('../lambdas/shared/auth', () => {
  const actual = jest.requireActual('../lambdas/shared/auth') as typeof import('../lambdas/shared/auth');
  return {
    ...actual,
    verifyFirebaseIdToken: jest.fn(),
  };
});

import { verifyFirebaseIdToken } from '../lambdas/shared/auth';
const mockVerifyFirebaseIdToken = verifyFirebaseIdToken as jest.MockedFunction<
  typeof verifyFirebaseIdToken
>;

function createMockEvent(
  method: string,
  path: string,
  options?: {
    body?: unknown;
    authorization?: string;
  }
): APIGatewayProxyEventV2 {
  return {
    version: '2.0',
    routeKey: `${method} ${path}`,
    rawPath: path,
    rawQueryString: '',
    headers: {
      ...(options?.authorization ? { authorization: options.authorization } : {}),
    },
    body: options?.body ? JSON.stringify(options.body) : undefined,
    requestContext: {
      accountId: '123456789012',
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

const VALID_TOKEN = 'Bearer valid-firebase-token';
const VALID_ACCOUNT_ID = 'firebase-user-123';
const USERS_TABLE_NAME = 'test-users';

function decodedToken(overrides: Record<string, unknown> = {}) {
  return {
    uid: VALID_ACCOUNT_ID,
    aud: 'test-project',
    auth_time: 1704067200,
    exp: 1704153600,
    iat: 1704067200,
    iss: 'https://securetoken.google.com/test-project',
    sub: VALID_ACCOUNT_ID,
    firebase: {
      identities: {},
      sign_in_provider: 'password',
    },
    ...overrides,
  };
}

function mockUsersTableRow(item?: { uid: string; accountType: string } | null) {
  ddbMock.on(GetCommand).callsFake((input) => {
    if (input.TableName === USERS_TABLE_NAME) {
      return item ? { Item: item } : {};
    }
    return {};
  });
}

function mockAdminUser(uid = VALID_ACCOUNT_ID) {
  mockUsersTableRow({ uid, accountType: 'admin' });
}

function itemTransactCanceled(
  reasons: Array<{ Code: string; Message?: string }>
): TransactionCanceledException {
  return new TransactionCanceledException({
    message:
      'Transaction cancelled, please refer cancellation reasons for specific reasons',
    $metadata: {},
    CancellationReasons: reasons,
  });
}

describe('Catalog Write Lambda Handler', () => {
  beforeAll(() => {
    process.env.TABLE_NAME = 'test-table';
    process.env.USERS_TABLE_NAME = USERS_TABLE_NAME;
  });

  beforeEach(() => {
    ddbMock.reset();
    jest.clearAllMocks();
    mockAdminUser();
  });

  describe('POST /catalog/{catalogType}/versions - Publish New Version', () => {
    it('should publish new catalog version with valid Firebase JWT', async () => {
      mockVerifyFirebaseIdToken.mockResolvedValueOnce(decodedToken());

      ddbMock.on(QueryCommand).resolves({ Items: [] });
      ddbMock.on(PutCommand).resolves({});

      const event = createMockEvent('POST', '/catalog/class/versions', {
        authorization: VALID_TOKEN,
        body: {
          data: [{ classId: 'vanguard', displayName: 'Vanguard' }],
          releaseNotes: 'Initial release',
        },
      });

      const result = await handler(event, {} as never, {} as never);
      const response = result as { statusCode: number; body: string };

      expect(response.statusCode).toBe(201);

      const body = JSON.parse(response.body);
      expect(body.catalogType).toBe('class');
      expect(body.version).toBe(1);
      expect(body.status).toBe('published');
      expect(body.createdBy).toBe(VALID_ACCOUNT_ID);
      expect(body.releaseNotes).toBe('Initial release');
      expect(body.publishedAt).toBeDefined();
    });

    it('should allocate next version number when versions exist', async () => {
      mockVerifyFirebaseIdToken.mockResolvedValueOnce(decodedToken());

      ddbMock.on(QueryCommand).resolves({
        Items: [{ version: 3 }],
      });
      ddbMock.on(PutCommand).resolves({});

      const event = createMockEvent('POST', '/catalog/skill/versions', {
        authorization: VALID_TOKEN,
        body: {
          data: [{ skillId: 'basic-attack', displayName: 'Basic Attack' }],
        },
      });

      const result = await handler(event, {} as never, {} as never);
      const response = result as { statusCode: number; body: string };

      expect(response.statusCode).toBe(201);

      const body = JSON.parse(response.body);
      expect(body.version).toBe(4);
    });

    it('uses a consistent read when allocating the next version number (MMO-92)', async () => {
      mockVerifyFirebaseIdToken.mockResolvedValueOnce(decodedToken());

      ddbMock.on(QueryCommand).resolves({
        Items: [{ version: 3 }],
      });
      ddbMock.on(PutCommand).resolves({});

      const event = createMockEvent('POST', '/catalog/skill/versions', {
        authorization: VALID_TOKEN,
        body: {
          data: [{ skillId: 'basic-attack', displayName: 'Basic Attack' }],
        },
      });

      const result = await handler(event, {} as never, {} as never);
      const response = result as { statusCode: number; body: string };

      expect(response.statusCode).toBe(201);

      const versionQueries = ddbMock.commandCalls(QueryCommand);
      expect(versionQueries).toHaveLength(1);
      expect(versionQueries[0].args[0].input.ConsistentRead).toBe(true);
      expect(versionQueries[0].args[0].input.IndexName).toBeUndefined();
      expect(versionQueries[0].args[0].input.KeyConditionExpression).toContain('PK');
      expect(versionQueries[0].args[0].input.ExpressionAttributeValues).toEqual({
        ':pk': 'CATALOG#skill',
        ':skPrefix': 'VERSION#',
      });
      expect(versionQueries[0].args[0].input.Limit).toBe(1);
      expect(versionQueries[0].args[0].input.ScanIndexForward).toBe(false);
    });

    it('should support combat-constants catalog type with object data', async () => {
      mockVerifyFirebaseIdToken.mockResolvedValueOnce(decodedToken());

      ddbMock.on(QueryCommand).resolves({ Items: [] });
      ddbMock.on(PutCommand).resolves({});

      const event = createMockEvent('POST', '/catalog/combat-constants/versions', {
        authorization: VALID_TOKEN,
        body: {
          data: { powerScaling: { baseDamageMultiplier: 1.0 } },
        },
      });

      const result = await handler(event, {} as never, {} as never);
      const response = result as { statusCode: number; body: string };

      expect(response.statusCode).toBe(201);

      const body = JSON.parse(response.body);
      expect(body.catalogType).toBe('combat-constants');
    });
  });

  describe('Authentication - Reject Missing/Invalid JWT', () => {
    it('should return 401 when no Authorization header provided', async () => {
      const event = createMockEvent('POST', '/catalog/class/versions', {
        body: { data: [] },
      });

      const result = await handler(event, {} as never, {} as never);
      const response = result as { statusCode: number; body: string };

      expect(response.statusCode).toBe(401);

      const body = JSON.parse(response.body);
      expect(body.error).toContain('Firebase ID token required');
    });

    it('should return 401 when Authorization header has no Bearer prefix', async () => {
      const event = createMockEvent('POST', '/catalog/class/versions', {
        authorization: 'invalid-token',
        body: { data: [] },
      });

      const result = await handler(event, {} as never, {} as never);
      const response = result as { statusCode: number; body: string };

      expect(response.statusCode).toBe(401);
    });

    it('should return 401 when Firebase token verification fails', async () => {
      mockVerifyFirebaseIdToken.mockRejectedValueOnce(new Error('Token expired'));

      const event = createMockEvent('POST', '/catalog/class/versions', {
        authorization: 'Bearer expired-token',
        body: { data: [] },
      });

      const result = await handler(event, {} as never, {} as never);
      const response = result as { statusCode: number; body: string };

      expect(response.statusCode).toBe(401);

      const body = JSON.parse(response.body);
      expect(body.error).toContain('Firebase ID token required');
    });

    it('should return 401 when token is malformed', async () => {
      mockVerifyFirebaseIdToken.mockRejectedValueOnce(
        new Error('Decoding Firebase ID token failed')
      );

      const event = createMockEvent('POST', '/catalog/class/versions', {
        authorization: 'Bearer malformed.token.here',
        body: { data: [] },
      });

      const result = await handler(event, {} as never, {} as never);
      const response = result as { statusCode: number; body: string };

      expect(response.statusCode).toBe(401);
      expect(response.statusCode).not.toBe(403);
      expect(response.statusCode).not.toBe(500);
    });

    it('should return 401 (not 403/500) when the token is expired', async () => {
      mockVerifyFirebaseIdToken.mockRejectedValueOnce(new Error('Token expired'));

      const event = createMockEvent('POST', '/catalog/class/versions', {
        authorization: 'Bearer expired-id-token',
        body: { data: [{ classId: 'vanguard' }] },
      });

      const result = await handler(event, {} as never, {} as never);
      const response = result as { statusCode: number; body: string };

      expect(response.statusCode).toBe(401);
      expect(JSON.parse(response.body).error).toContain('Firebase ID token required');
    });

    it('should return 401 when the token audience is wrong', async () => {
      mockVerifyFirebaseIdToken.mockRejectedValueOnce(
        new Error('Firebase ID token has incorrect "aud" (audience) claim')
      );

      const event = createMockEvent('POST', '/catalog/class/versions', {
        authorization: 'Bearer wrong-audience-token',
        body: { data: [{ classId: 'vanguard' }] },
      });

      const result = await handler(event, {} as never, {} as never);
      const response = result as { statusCode: number; body: string };

      expect(response.statusCode).toBe(401);
      expect(JSON.parse(response.body).error).toContain('Firebase ID token required');
    });
  });

  describe('Authorization - Users table accountType (MMO-27)', () => {
    it('should return 403 when the users table has no row for the uid', async () => {
      mockVerifyFirebaseIdToken.mockResolvedValueOnce(decodedToken());
      mockUsersTableRow(null);

      const event = createMockEvent('POST', '/catalog/class/versions', {
        authorization: VALID_TOKEN,
        body: { data: [{ classId: 'vanguard' }] },
      });

      const result = await handler(event, {} as never, {} as never);
      const response = result as { statusCode: number; body: string };

      expect(response.statusCode).toBe(403);
      expect(JSON.parse(response.body).error).toContain('Account is not admin');
    });

    it('should return 403 when accountType is player', async () => {
      mockVerifyFirebaseIdToken.mockResolvedValueOnce(decodedToken());
      mockUsersTableRow({ uid: VALID_ACCOUNT_ID, accountType: 'player' });

      const event = createMockEvent('POST', '/catalog/class/versions', {
        authorization: VALID_TOKEN,
        body: { data: [{ classId: 'vanguard' }] },
      });

      const result = await handler(event, {} as never, {} as never);
      const response = result as { statusCode: number; body: string };

      expect(response.statusCode).toBe(403);
      expect(JSON.parse(response.body).error).toContain('Account is not admin');
    });

    it('should return 201 when accountType is admin', async () => {
      mockVerifyFirebaseIdToken.mockResolvedValueOnce(decodedToken());
      mockAdminUser();
      ddbMock.on(QueryCommand).resolves({ Items: [] });
      ddbMock.on(PutCommand).resolves({});

      const event = createMockEvent('POST', '/catalog/class/versions', {
        authorization: VALID_TOKEN,
        body: { data: [{ classId: 'vanguard' }] },
      });

      const result = await handler(event, {} as never, {} as never);
      const response = result as { statusCode: number; body: string };

      expect(response.statusCode).toBe(201);
    });

    it('should ignore leftover Firebase admin custom claims', async () => {
      mockVerifyFirebaseIdToken.mockResolvedValueOnce(decodedToken({ admin: true }));
      mockUsersTableRow({ uid: VALID_ACCOUNT_ID, accountType: 'player' });

      const event = createMockEvent('POST', '/catalog/class/versions', {
        authorization: VALID_TOKEN,
        body: { data: [{ classId: 'vanguard' }] },
      });

      const result = await handler(event, {} as never, {} as never);
      const response = result as { statusCode: number; body: string };

      expect(response.statusCode).toBe(403);
    });
  });

  describe('Immutability - Reject Overwrite of Published Version', () => {
    it('should return 409 when version already exists (race condition)', async () => {
      mockVerifyFirebaseIdToken.mockResolvedValueOnce(decodedToken());

      ddbMock.on(QueryCommand).resolves({ Items: [{ version: 1 }] });

      const conditionalError = new ConditionalCheckFailedException({
        message: 'The conditional request failed',
        $metadata: {},
      });
      ddbMock.on(PutCommand).rejects(conditionalError);

      const event = createMockEvent('POST', '/catalog/class/versions', {
        authorization: VALID_TOKEN,
        body: {
          data: [{ classId: 'vanguard' }],
        },
      });

      const result = await handler(event, {} as never, {} as never);
      const response = result as { statusCode: number; body: string };

      expect(response.statusCode).toBe(409);

      const body = JSON.parse(response.body);
      expect(body.error).toContain('already exists');
      expect(body.error).toContain('Retry');
    });
  });

  describe('Validation - Invalid Catalog Type and Payload', () => {
    beforeEach(() => {
      mockVerifyFirebaseIdToken.mockResolvedValue(decodedToken());
    });

    it('should return 400 for invalid catalog type', async () => {
      const event = createMockEvent('POST', '/catalog/invalid-type/versions', {
        authorization: VALID_TOKEN,
        body: { data: [] },
      });

      const result = await handler(event, {} as never, {} as never);
      const response = result as { statusCode: number; body: string };

      expect(response.statusCode).toBe(400);

      const body = JSON.parse(response.body);
      expect(body.error).toContain('Invalid catalog type');
      expect(body.error).toContain('Valid types:');
    });

    it('should return 400 when body is not valid JSON', async () => {
      const event = createMockEvent('POST', '/catalog/class/versions', {
        authorization: VALID_TOKEN,
      });
      event.body = 'not valid json';

      const result = await handler(event, {} as never, {} as never);
      const response = result as { statusCode: number; body: string };

      expect(response.statusCode).toBe(400);

      const body = JSON.parse(response.body);
      expect(body.error).toContain('valid JSON');
    });

    it('should return 400 when data is missing', async () => {
      const event = createMockEvent('POST', '/catalog/class/versions', {
        authorization: VALID_TOKEN,
        body: { releaseNotes: 'no data field' },
      });

      const result = await handler(event, {} as never, {} as never);
      const response = result as { statusCode: number; body: string };

      expect(response.statusCode).toBe(400);

      const body = JSON.parse(response.body);
      expect(body.error).toContain('data is required');
    });

    it('should return 400 when class data is not an array', async () => {
      const event = createMockEvent('POST', '/catalog/class/versions', {
        authorization: VALID_TOKEN,
        body: { data: { notAnArray: true } },
      });

      const result = await handler(event, {} as never, {} as never);
      const response = result as { statusCode: number; body: string };

      expect(response.statusCode).toBe(400);

      const body = JSON.parse(response.body);
      expect(body.error).toContain('must be an array');
    });

    it('should return 400 when combat-constants data is an array', async () => {
      const event = createMockEvent('POST', '/catalog/combat-constants/versions', {
        authorization: VALID_TOKEN,
        body: { data: [{ notAnObject: true }] },
      });

      const result = await handler(event, {} as never, {} as never);
      const response = result as { statusCode: number; body: string };

      expect(response.statusCode).toBe(400);

      const body = JSON.parse(response.body);
      expect(body.error).toContain('must be an object');
    });

    it('rejects negative timing.globalCooldown', async () => {
      const event = createMockEvent('POST', '/catalog/combat-constants/versions', {
        authorization: VALID_TOKEN,
        body: { data: { powerScaling: {}, timing: { globalCooldown: -1 } } },
      });

      const result = await handler(event, {} as never, {} as never);
      const response = result as { statusCode: number; body: string };

      expect(response.statusCode).toBe(400);
      expect(JSON.parse(response.body).error).toContain('timing.globalCooldown');
    });

    it('rejects non-number timing.globalCooldown', async () => {
      const event = createMockEvent('POST', '/catalog/combat-constants/versions', {
        authorization: VALID_TOKEN,
        body: { data: { powerScaling: {}, timing: { globalCooldown: '0.75' } } },
      });

      const result = await handler(event, {} as never, {} as never);
      const response = result as { statusCode: number; body: string };

      expect(response.statusCode).toBe(400);
      expect(JSON.parse(response.body).error).toContain('timing.globalCooldown');
    });

    it('should validate all array-based catalog types', async () => {
      const arrayTypes = ['skill', 'status', 'element', 'resonance', 'item', 'monster', 'drop-table'];

      for (const catalogType of arrayTypes) {
        const event = createMockEvent('POST', `/catalog/${catalogType}/versions`, {
          authorization: VALID_TOKEN,
          body: { data: { notAnArray: true } },
        });

        const result = await handler(event, {} as never, {} as never);
        const response = result as { statusCode: number; body: string };

        expect(response.statusCode).toBe(400);

        const body = JSON.parse(response.body);
        expect(body.error).toContain('must be an array');
      }
    });

    it('should return 400 when data is an empty array', async () => {
      const event = createMockEvent('POST', '/catalog/class/versions', {
        authorization: VALID_TOKEN,
        body: { data: [] },
      });

      const result = await handler(event, {} as never, {} as never);
      const response = result as { statusCode: number; body: string };

      expect(response.statusCode).toBe(400);
      expect(JSON.parse(response.body).error).toContain('empty array');
    });

    it('should return 400 when skill effect is not damage or heal', async () => {
      ddbMock.on(QueryCommand).resolves({ Items: [] });
      ddbMock.on(PutCommand).resolves({});

      const event = createMockEvent('POST', '/catalog/skill/versions', {
        authorization: VALID_TOKEN,
        body: {
          data: [
            { skillId: 'warden_mend', displayName: 'Mend', effect: 'buff' },
          ],
        },
      });

      const result = await handler(event, {} as never, {} as never);
      const response = result as { statusCode: number; body: string };

      expect(response.statusCode).toBe(400);
      expect(JSON.parse(response.body).error).toContain('effect');
      expect(JSON.parse(response.body).error).toContain('damage');
      expect(JSON.parse(response.body).error).toContain('heal');
    });

    it('should return 400 when one skill in the array has an invalid effect', async () => {
      const event = createMockEvent('POST', '/catalog/skill/versions', {
        authorization: VALID_TOKEN,
        body: {
          data: [
            { skillId: 'vanguard_cleaving_strike', effect: 'damage' },
            { skillId: 'warden_mend', effect: 'hot' },
          ],
        },
      });

      const result = await handler(event, {} as never, {} as never);
      const response = result as { statusCode: number; body: string };

      expect(response.statusCode).toBe(400);
      expect(JSON.parse(response.body).error).toContain('skill[1].effect');
    });

    it('should return 400 when skill effect is not a string', async () => {
      const event = createMockEvent('POST', '/catalog/skill/versions', {
        authorization: VALID_TOKEN,
        body: {
          data: [{ skillId: 'warden_mend', effect: 1 }],
        },
      });

      const result = await handler(event, {} as never, {} as never);
      const response = result as { statusCode: number; body: string };

      expect(response.statusCode).toBe(400);
      expect(JSON.parse(response.body).error).toContain('effect');
    });

    it('rejects unknown weaponVariants keys', async () => {
      mockVerifyFirebaseIdToken.mockResolvedValueOnce(decodedToken());

      const event = createMockEvent('POST', '/catalog/skill/versions', {
        authorization: VALID_TOKEN,
        body: {
          data: [
            {
              skillId: 'vanguard_cleaving_strike',
              weaponVariants: {
                '1h': { animationKey: 'vanguard_cleaving_strike_1h' },
                '3h': { animationKey: 'vanguard_cleaving_strike_3h' },
              },
            },
          ],
        },
      });

      const result = await handler(event, {} as never, {} as never);
      const response = result as { statusCode: number; body: string };

      expect(response.statusCode).toBe(400);
      expect(JSON.parse(response.body).error).toContain('weaponVariants');
      expect(JSON.parse(response.body).error).toContain('3h');
    });

    it('rejects negative damageMultiplier on weaponVariants', async () => {
      mockVerifyFirebaseIdToken.mockResolvedValueOnce(decodedToken());

      const event = createMockEvent('POST', '/catalog/skill/versions', {
        authorization: VALID_TOKEN,
        body: {
          data: [
            {
              skillId: 'vanguard_cleaving_strike',
              weaponVariants: { '1h': { damageMultiplier: -0.1 } },
            },
          ],
        },
      });

      const result = await handler(event, {} as never, {} as never);
      const response = result as { statusCode: number; body: string };

      expect(response.statusCode).toBe(400);
      expect(JSON.parse(response.body).error).toContain('damageMultiplier');
    });

    it('rejects negative timing values on weaponVariants', async () => {
      mockVerifyFirebaseIdToken.mockResolvedValueOnce(decodedToken());

      const event = createMockEvent('POST', '/catalog/skill/versions', {
        authorization: VALID_TOKEN,
        body: {
          data: [
            {
              skillId: 'vanguard_cleaving_strike',
              weaponVariants: { '1h': { timing: { recoveryMs: -1 } } },
            },
          ],
        },
      });

      const result = await handler(event, {} as never, {} as never);
      const response = result as { statusCode: number; body: string };

      expect(response.statusCode).toBe(400);
      expect(JSON.parse(response.body).error).toContain('recoveryMs');
    });

    it('rejects negative range on weaponVariants', async () => {
      mockVerifyFirebaseIdToken.mockResolvedValueOnce(decodedToken());

      const event = createMockEvent('POST', '/catalog/skill/versions', {
        authorization: VALID_TOKEN,
        body: {
          data: [
            {
              skillId: 'vanguard_cleaving_strike',
              weaponVariants: { '2h': { range: -1 } },
            },
          ],
        },
      });

      const result = await handler(event, {} as never, {} as never);
      const response = result as { statusCode: number; body: string };

      expect(response.statusCode).toBe(400);
      expect(JSON.parse(response.body).error).toContain('range');
    });

    it('rejects displacement maxDistance above 30', async () => {
      mockVerifyFirebaseIdToken.mockResolvedValueOnce(decodedToken());

      const event = createMockEvent('POST', '/catalog/skill/versions', {
        authorization: VALID_TOKEN,
        body: {
          data: [
            {
              skillId: 'vanguard_overrun',
              weaponVariants: {
                '1h': {
                  displacement: { kind: 'dash', maxDistance: 30.1, durationMs: 600 },
                },
              },
            },
          ],
        },
      });

      const result = await handler(event, {} as never, {} as never);
      const response = result as { statusCode: number; body: string };

      expect(response.statusCode).toBe(400);
      expect(JSON.parse(response.body).error).toContain('maxDistance');
    });

    it('rejects displacement durationMs of 0 or less', async () => {
      mockVerifyFirebaseIdToken.mockResolvedValueOnce(decodedToken());

      const event = createMockEvent('POST', '/catalog/skill/versions', {
        authorization: VALID_TOKEN,
        body: {
          data: [
            {
              skillId: 'vanguard_overrun',
              weaponVariants: {
                '1h': {
                  displacement: { kind: 'dash', maxDistance: 10, durationMs: 0 },
                },
              },
            },
          ],
        },
      });

      const result = await handler(event, {} as never, {} as never);
      const response = result as { statusCode: number; body: string };

      expect(response.statusCode).toBe(400);
      expect(JSON.parse(response.body).error).toContain('durationMs');
    });

    it('rejects weaponVariants that is not an object', async () => {
      mockVerifyFirebaseIdToken.mockResolvedValueOnce(decodedToken());

      const event = createMockEvent('POST', '/catalog/skill/versions', {
        authorization: VALID_TOKEN,
        body: {
          data: [{ skillId: 'vanguard_cleaving_strike', weaponVariants: [] }],
        },
      });

      const result = await handler(event, {} as never, {} as never);
      const response = result as { statusCode: number; body: string };

      expect(response.statusCode).toBe(400);
      expect(JSON.parse(response.body).error).toContain('weaponVariants');
      expect(JSON.parse(response.body).error).toContain('object');
    });
  });

  describe('Route Handling', () => {
    beforeEach(() => {
      mockVerifyFirebaseIdToken.mockResolvedValue(decodedToken());
    });

    it('should return 404 for unknown routes', async () => {
      const event = createMockEvent('POST', '/catalog/unknown/route', {
        authorization: VALID_TOKEN,
        body: { data: [] },
      });

      const result = await handler(event, {} as never, {} as never);
      const response = result as { statusCode: number; body: string };

      expect(response.statusCode).toBe(404);

      const body = JSON.parse(response.body);
      expect(body.error).toBe('Route not found');
    });

    it('should return 404 for GET requests to write endpoint', async () => {
      const event = createMockEvent('GET', '/catalog/class/versions', {
        authorization: VALID_TOKEN,
      });

      const result = await handler(event, {} as never, {} as never);
      const response = result as { statusCode: number; body: string };

      expect(response.statusCode).toBe(404);
    });
  });

  describe('Error Handling', () => {
    it('should return 500 for DynamoDB errors', async () => {
      mockVerifyFirebaseIdToken.mockResolvedValueOnce(decodedToken());

      ddbMock.on(QueryCommand).rejects(new Error('DynamoDB connection failed'));

      const event = createMockEvent('POST', '/catalog/class/versions', {
        authorization: VALID_TOKEN,
        body: { data: [{ classId: 'vanguard' }] },
      });

      const result = await handler(event, {} as never, {} as never);
      const response = result as { statusCode: number; body: string };

      expect(response.statusCode).toBe(500);
    });
  });
});

describe('All Catalog Types Support', () => {
  const ALL_CATALOG_TYPES = [
    'combat-constants',
    'class',
    'skill',
    'status',
    'element',
    'resonance',
    'item',
    'monster',
    'drop-table',
  ];

  function sampleCatalogData(catalogType: string): unknown {
    switch (catalogType) {
      case 'combat-constants':
        return { powerScaling: {} };
      case 'item':
        return [
          {
            id: 'iron_shard',
            wireId: 1,
            name: 'Iron Shard',
            iconRef: 'icons/items/iron_shard.png',
            stackSize: 99,
            rarity: 'common',
          },
        ];
      case 'drop-table':
        return [
          {
            id: 'rustback_drops',
            entries: [
              { itemId: 'iron_shard', chance: 0.8, minQuantity: 1, maxQuantity: 3 },
            ],
          },
        ];
      case 'monster':
        return [
          {
            id: 'rustback_beetle',
            name: 'Rustback Beetle',
            dropTableId: 'rustback_drops',
            xpReward: 25,
            moneyReward: 5,
          },
        ];
      default:
        return [{ id: 'test' }];
    }
  }

  beforeAll(() => {
    process.env.TABLE_NAME = 'test-table';
    process.env.USERS_TABLE_NAME = USERS_TABLE_NAME;
  });

  beforeEach(() => {
    ddbMock.reset();
    jest.clearAllMocks();
    mockAdminUser();

    mockVerifyFirebaseIdToken.mockResolvedValue(decodedToken());

    ddbMock.on(QueryCommand).callsFake((input) => {
      if (input.IndexName === 'GSI2') {
        const prefix = input.ExpressionAttributeValues?.[':prefix'] as string;
        if (prefix?.startsWith('item#')) {
          return {
            Items: [{ data: [{ id: 'iron_shard' }], version: 1 }],
          };
        }
        if (prefix?.startsWith('drop-table#')) {
          return {
            Items: [{ data: [{ id: 'rustback_drops' }], version: 1 }],
          };
        }
        return { Items: [] };
      }
      return { Items: [] };
    });
    ddbMock.on(PutCommand).resolves({});
    ddbMock.on(TransactWriteCommand).resolves({});
  });

  it.each(ALL_CATALOG_TYPES)('should accept valid %s catalog', async (catalogType) => {
    const data = sampleCatalogData(catalogType);

    const event = createMockEvent('POST', `/catalog/${catalogType}/versions`, {
      authorization: VALID_TOKEN,
      body: { data },
    });

    const result = await handler(event, {} as never, {} as never);
    const response = result as { statusCode: number; body: string };

    expect(response.statusCode).toBe(201);

    const body = JSON.parse(response.body);
    expect(body.catalogType).toBe(catalogType);
    expect(body.status).toBe('published');
  });
});

/**
 * Admin Publish Scenarios - MMO-11
 *
 * Tests for admin catalog publish workflow with seed-shaped data.
 * Validates that the API accepts complete entity structures matching
 * the TypeScript models and seed data shapes.
 */
describe('Admin Publish Scenarios (MMO-11)', () => {
  beforeAll(() => {
    process.env.TABLE_NAME = 'test-table';
    process.env.USERS_TABLE_NAME = USERS_TABLE_NAME;
  });

  beforeEach(() => {
    ddbMock.reset();
    jest.clearAllMocks();
    mockAdminUser();

    mockVerifyFirebaseIdToken.mockResolvedValue(decodedToken());

    ddbMock.on(QueryCommand).resolves({ Items: [] });
    ddbMock.on(PutCommand).resolves({});
  });

  describe('Class Catalog - Seed Shape Validation', () => {
    it('should accept class with full startingStats structure', async () => {
      const classData = [
        {
          classId: 'vanguard',
          displayName: 'Vanguard',
          description: 'A stalwart frontline defender who protects allies.',
          primaryResource: 'resolve',
          startingStats: {
            strength: 12,
            finesse: 7,
            vitality: 12,
            intellect: 4,
            precision: 6,
            luck: 5,
            tech: 4,
            hp: 150,
            resourcePool: 100,
            armor: 20,
            attackPower: 26,
            spellPower: 9,
            movementSpeed: 5.0,
          },
          resonance: 'valor',
          roles: ['tank', 'dps'],
        },
      ];

      const event = createMockEvent('POST', '/catalog/class/versions', {
        authorization: VALID_TOKEN,
        body: { data: classData, releaseNotes: 'Initial class definitions' },
      });

      const result = await handler(event, {} as never, {} as never);
      const response = result as { statusCode: number; body: string };

      expect(response.statusCode).toBe(201);
      const body = JSON.parse(response.body);
      expect(body.catalogType).toBe('class');
      expect(body.releaseNotes).toBe('Initial class definitions');
    });

    it('should accept class with optional secondaryResource (Warden)', async () => {
      const wardenClass = [
        {
          classId: 'warden',
          displayName: 'Warden',
          description: 'A divine guardian who balances offensive judgment and protective radiance.',
          primaryResource: 'radiance',
          secondaryResource: 'judgement',
          startingStats: {
            strength: 5,
            finesse: 6,
            vitality: 10,
            intellect: 12,
            precision: 6,
            luck: 6,
            tech: 5,
            hp: 120,
            resourcePool: 100,
            armor: 12,
            attackPower: 12,
            spellPower: 25,
            movementSpeed: 5.0,
          },
          resonance: 'sanctuary',
          roles: ['healer', 'support'],
        },
      ];

      const event = createMockEvent('POST', '/catalog/class/versions', {
        authorization: VALID_TOKEN,
        body: { data: wardenClass },
      });

      const result = await handler(event, {} as never, {} as never);
      const response = result as { statusCode: number; body: string };

      expect(response.statusCode).toBe(201);
    });
  });

  describe('Combat Constants - Nested powerScaling Structure', () => {
    it('should accept combat constants with full nested structure', async () => {
      const combatConstants = {
        powerScaling: {
          physicalPower: { strengthMultiplier: 2, levelMultiplier: 1.5 },
          spellPower: { intellectMultiplier: 2, levelMultiplier: 1 },
          techPower: { techMultiplier: 2, levelMultiplier: 1 },
          devicePower: { techDivisor: 100 },
        },
        speed: {
          attackSpeed: { finesseConstant: 400, attackSpeedCap: 2.5 },
          dodgeRecovery: { finesseConstant: 1000 },
        },
        vitality: {
          maxHp: { vitalityDivisor: 100 },
          healingReceived: { vitalityDivisor: 1000 },
        },
        accuracy: {
          baseHitChance: 0.90,
          accuracyBonus: { precisionConstant: 300, maxAccuracyBonus: 0.15 },
          weakPoint: { precisionMultiplier: 0.0015 },
        },
        critical: {
          baseCritChance: 0.05,
          critChance: { luckConstant: 500, maxLuckCritBonus: 0.30 },
          procChance: { luckDivisor: 500 },
          criticalDamageMultiplier: 1.50,
        },
        defense: {
          defenseConstant: { baseConstant: 200, levelMultiplier: 15 },
          armorReductionPerPoint: 0.001,
          maxArmorReduction: 0.75,
          blockDamageReduction: 0.60,
        },
        glancingHit: { damageMultiplier: 0.50, canCrit: false, canStagger: false },
        status: { resistanceConstant: 100 },
        statAllocationBands: [
          { minLevel: 1, maxLevel: 10, pointsPerLevel: 2, allocationCostPerPoint: 1 },
          { minLevel: 11, maxLevel: 30, pointsPerLevel: 3, allocationCostPerPoint: 1 },
        ],
        statCaps: { softCap: 100, hardCap: 150, softCapPenalty: 0.50 },
        dodge: { baseDodgeChance: 0.02, maxDodgeChance: 0.40 },
        timing: {
          globalCooldown: 0.75,
          outOfCombatHpRegen: 0.05,
          outOfCombatResourceRegen: 0.10,
          combatDropoffSeconds: 10,
        },
        stagger: {
          baseStaggerThreshold: 100,
          staggerRecoveryRate: 10,
          staggerDurationSeconds: 2,
          staggerImmunitySeconds: 3,
        },
        pvp: {
          globalDamageMultiplier: 0.80,
          globalHealingMultiplier: 0.75,
          ccDurationMultiplier: 0.50,
          executeThresholdModifier: -0.10,
        },
        additionalConstants: {
          defaultAttackRange: 2.5,
          targetRange: 30,
          aoiRadius: 30,
        },
      };

      const event = createMockEvent('POST', '/catalog/combat-constants/versions', {
        authorization: VALID_TOKEN,
        body: { data: combatConstants, releaseNotes: 'Combat constants v2' },
      });

      const result = await handler(event, {} as never, {} as never);
      const response = result as { statusCode: number; body: string };

      expect(response.statusCode).toBe(201);
      const body = JSON.parse(response.body);
      expect(body.catalogType).toBe('combat-constants');
    });

    it('should accept combat constants with decimal percentages (1.50 = 150%)', async () => {
      const combatConstants = {
        powerScaling: {
          physicalPower: { strengthMultiplier: 2, levelMultiplier: 1.5 },
          spellPower: { intellectMultiplier: 2, levelMultiplier: 1 },
          techPower: { techMultiplier: 2, levelMultiplier: 1 },
          devicePower: { techDivisor: 100 },
        },
        critical: {
          baseCritChance: 0.05,
          critChance: { luckConstant: 500, maxLuckCritBonus: 0.30 },
          procChance: { luckDivisor: 500 },
          criticalDamageMultiplier: 1.50,
        },
      };

      const event = createMockEvent('POST', '/catalog/combat-constants/versions', {
        authorization: VALID_TOKEN,
        body: { data: combatConstants },
      });

      const result = await handler(event, {} as never, {} as never);
      const response = result as { statusCode: number; body: string };

      expect(response.statusCode).toBe(201);
    });

    it('accepts constants without the field', async () => {
      let capturedItem: unknown = null;
      ddbMock.on(PutCommand).callsFake((input) => {
        capturedItem = input.Item;
        return {};
      });

      const event = createMockEvent('POST', '/catalog/combat-constants/versions', {
        authorization: VALID_TOKEN,
        body: { data: { powerScaling: { baseDamageMultiplier: 1.0 } } },
      });

      const result = await handler(event, {} as never, {} as never);
      const response = result as { statusCode: number; body: string };

      expect(response.statusCode).toBe(201);
      const stored = capturedItem as { data: { timing?: { globalCooldown?: number } } };
      expect(stored.data.timing).toBeUndefined();
    });

    it('accepts 0 and 0.75', async () => {
      for (const globalCooldown of [0, 0.75]) {
        ddbMock.reset();
        mockAdminUser();
        mockVerifyFirebaseIdToken.mockResolvedValue(decodedToken());
        ddbMock.on(QueryCommand).resolves({ Items: [] });
        let capturedItem: unknown = null;
        ddbMock.on(PutCommand).callsFake((input) => {
          capturedItem = input.Item;
          return {};
        });

        const event = createMockEvent('POST', '/catalog/combat-constants/versions', {
          authorization: VALID_TOKEN,
          body: { data: { powerScaling: {}, timing: { globalCooldown } } },
        });

        const result = await handler(event, {} as never, {} as never);
        const response = result as { statusCode: number; body: string };

        expect(response.statusCode).toBe(201);
        const stored = capturedItem as { data: { timing: { globalCooldown: number } } };
        expect(stored.data.timing.globalCooldown).toBe(globalCooldown);
      }
    });
  });

  describe('Skill Catalog - Timing and Stagger Validation', () => {
    it('should accept skill with timing, stagger, and pvpMultipliers', async () => {
      const skillData = [
        {
          skillId: 'vanguard_cleaving_strike',
          classId: 'vanguard',
          displayName: 'Cleaving Strike',
          description: '1.50 P + 0.60 STR, 120° arc. +8 Resolve per target; max +16.',
          kind: 'active',
          resourceId: null,
          resourceCost: 0,
          resourceEffects: [
            { resourceId: 'resolve', amount: 8, isPercentOfMax: false, perTargetBonus: 8 },
          ],
          cooldownSeconds: 0,
          charges: 1,
          chargeRechargeSeconds: 0,
          castTimeSeconds: 0,
          castableWhileMoving: false,
          range: 0,
          coefficients: {
            basePower: 1.50,
            scaling: [
              { stat: 'attackPower', coefficient: 1.50 },
              { stat: 'strength', coefficient: 0.60 },
            ],
            element: 'physical',
          },
          timing: { castMs: 0, activeMs: 350, recoveryMs: 300 },
          stagger: { staggerPower: 20, canStagger: true },
          pvpMultipliers: {
            damageMultiplier: 0.90,
            resourceOverride: { resourceId: 'resolve', amount: 12 },
          },
          unlockLevel: 1,
          iconPath: 'icons/skills/vanguard/cleaving_strike.png',
        },
      ];

      const event = createMockEvent('POST', '/catalog/skill/versions', {
        authorization: VALID_TOKEN,
        body: { data: skillData },
      });

      const result = await handler(event, {} as never, {} as never);
      const response = result as { statusCode: number; body: string };

      expect(response.statusCode).toBe(201);
    });

    it('should accept skill with perStack coefficients (Sever)', async () => {
      const severSkill = [
        {
          skillId: 'shade_sever',
          classId: 'shade',
          displayName: 'Sever',
          description: '1.50/2.00/2.60/3.30/4.20 P + 0.40 FIN per stack.',
          kind: 'active',
          resourceId: 'momentum',
          resourceCost: 1,
          cooldownSeconds: 6,
          charges: 1,
          chargeRechargeSeconds: 0,
          castTimeSeconds: 0,
          castableWhileMoving: false,
          range: 0,
          coefficients: {
            basePower: 1.50,
            scaling: [
              { stat: 'attackPower', coefficient: 1.50 },
              { stat: 'finesse', coefficient: 0.40 },
            ],
            element: 'physical',
            perStack: {
              basePowerPerStack: [1.50, 2.00, 2.60, 3.30, 4.20],
            },
          },
          timing: { castMs: 250, activeMs: 200, recoveryMs: 550 },
          stagger: { staggerPower: 15, perStackStagger: 15, canStagger: true },
          pvpMultipliers: { damageMultiplier: 0.80 },
          unlockLevel: 16,
          iconPath: 'icons/skills/shade/sever.png',
        },
      ];

      const event = createMockEvent('POST', '/catalog/skill/versions', {
        authorization: VALID_TOKEN,
        body: { data: severSkill },
      });

      const result = await handler(event, {} as never, {} as never);
      const response = result as { statusCode: number; body: string };

      expect(response.statusCode).toBe(201);
    });

    it('should accept skill with effect heal (MMO-73)', async () => {
      let capturedItem: unknown = null;
      ddbMock.on(PutCommand).callsFake((input) => {
        capturedItem = input.Item;
        return {};
      });

      const skillData = [
        {
          skillId: 'warden_mend',
          classId: 'warden',
          displayName: 'Mend',
          description: '1.70 Healing Power + 0.50 INT. +15 Judgement.',
          kind: 'active',
          effect: 'heal',
          resourceId: null,
          resourceCost: 0,
          cooldownSeconds: 3,
          charges: 1,
          chargeRechargeSeconds: 0,
          castTimeSeconds: 0.45,
          castableWhileMoving: false,
          range: 30,
          coefficients: {
            basePower: 1.70,
            scaling: [
              { stat: 'healingPower', coefficient: 1.70 },
              { stat: 'intellect', coefficient: 0.50 },
            ],
          },
          unlockLevel: 4,
          iconPath: 'icons/skills/warden/mend.png',
        },
      ];

      const event = createMockEvent('POST', '/catalog/skill/versions', {
        authorization: VALID_TOKEN,
        body: { data: skillData },
      });

      const result = await handler(event, {} as never, {} as never);
      const response = result as { statusCode: number; body: string };

      expect(response.statusCode).toBe(201);
      const stored = capturedItem as { data: Array<{ effect?: string }> };
      expect(stored.data[0].effect).toBe('heal');
    });

    it('accepts skill without weaponVariants (backward compatible)', async () => {
      let capturedItem: unknown = null;
      ddbMock.on(PutCommand).callsFake((input) => {
        capturedItem = input.Item;
        return {};
      });

      const skillData = [
        {
          skillId: 'ranger_quickshot',
          classId: 'ranger',
          displayName: 'Quickshot',
          kind: 'active',
          resourceId: null,
          resourceCost: 0,
          cooldownSeconds: 5,
          charges: 2,
          chargeRechargeSeconds: 5,
          castTimeSeconds: 0,
          castableWhileMoving: true,
          range: 30,
          coefficients: { basePower: 1.1, scaling: [] },
          unlockLevel: 1,
          iconPath: 'icons/skills/ranger/quickshot.png',
        },
      ];

      const event = createMockEvent('POST', '/catalog/skill/versions', {
        authorization: VALID_TOKEN,
        body: { data: skillData },
      });

      const result = await handler(event, {} as never, {} as never);
      const response = result as { statusCode: number; body: string };

      expect(response.statusCode).toBe(201);
      const stored = capturedItem as { data: Array<{ weaponVariants?: unknown }> };
      expect(stored.data[0].weaponVariants).toBeUndefined();
    });

    it('accepts valid weaponVariants', async () => {
      let capturedItem: unknown = null;
      ddbMock.on(PutCommand).callsFake((input) => {
        capturedItem = input.Item;
        return {};
      });

      const skillData = [
        {
          skillId: 'vanguard_overrun',
          classId: 'vanguard',
          displayName: 'Overrun',
          kind: 'active',
          resourceId: 'resolve',
          resourceCost: 15,
          cooldownSeconds: 12,
          charges: 1,
          chargeRechargeSeconds: 0,
          castTimeSeconds: 0,
          castableWhileMoving: true,
          range: 10,
          coefficients: { basePower: 1.3, scaling: [] },
          unlockLevel: 40,
          iconPath: 'icons/skills/vanguard/overrun.png',
          weaponVariants: {
            '1h': {
              animationKey: 'vanguard_overrun_1h',
              damageMultiplier: 1.0,
              range: 10,
              timing: { activeMs: 600 },
              displacement: { kind: 'dash', maxDistance: 10, durationMs: 600 },
            },
            '2h': {
              animationKey: 'vanguard_overrun_2h',
              displacement: { kind: 'dash', maxDistance: 10, durationMs: 600 },
            },
          },
        },
      ];

      const event = createMockEvent('POST', '/catalog/skill/versions', {
        authorization: VALID_TOKEN,
        body: { data: skillData },
      });

      const result = await handler(event, {} as never, {} as never);
      const response = result as { statusCode: number; body: string };

      expect(response.statusCode).toBe(201);
      const stored = capturedItem as {
        data: Array<{ weaponVariants?: { '1h'?: { animationKey?: string } } }>;
      };
      expect(stored.data[0].weaponVariants?.['1h']?.animationKey).toBe(
        'vanguard_overrun_1h'
      );
    });

    it('should accept skill with omitted effect and store it unchanged', async () => {
      let capturedItem: unknown = null;
      ddbMock.on(PutCommand).callsFake((input) => {
        capturedItem = input.Item;
        return {};
      });

      const skillData = [
        {
          skillId: 'vanguard_cleaving_strike',
          classId: 'vanguard',
          displayName: 'Cleaving Strike',
          kind: 'active',
          resourceId: null,
          resourceCost: 0,
          cooldownSeconds: 0,
          charges: 1,
          chargeRechargeSeconds: 0,
          castTimeSeconds: 0,
          castableWhileMoving: false,
          range: 0,
          coefficients: { basePower: 1.5, scaling: [] },
          unlockLevel: 1,
          iconPath: 'icons/skills/vanguard/cleaving_strike.png',
        },
      ];

      const event = createMockEvent('POST', '/catalog/skill/versions', {
        authorization: VALID_TOKEN,
        body: { data: skillData },
      });

      const result = await handler(event, {} as never, {} as never);
      const response = result as { statusCode: number; body: string };

      expect(response.statusCode).toBe(201);
      const stored = capturedItem as { data: Array<{ effect?: string }> };
      expect(stored.data[0].effect).toBeUndefined();
    });

    it('should accept reaction skill with internalCooldownSeconds', async () => {
      const reactionSkill = [
        {
          skillId: 'arcanist_thermal_shock',
          classId: 'arcanist',
          displayName: 'Thermal Shock',
          description: 'REACTION: 2.30 P + 1.00 INT; consumes Flame+Frost.',
          kind: 'reaction',
          resourceId: null,
          resourceCost: 0,
          cooldownSeconds: 0,
          internalCooldownSeconds: 1,
          charges: 1,
          chargeRechargeSeconds: 0,
          castTimeSeconds: 0,
          castableWhileMoving: true,
          range: 30,
          coefficients: {
            basePower: 2.30,
            scaling: [
              { stat: 'spellPower', coefficient: 2.30 },
              { stat: 'intellect', coefficient: 1.00 },
            ],
            element: 'arcane',
          },
          timing: { castMs: 0, activeMs: 0, recoveryMs: 0, activePhaseType: 'reaction' },
          stagger: { staggerPower: 55, canStagger: true },
          pvpMultipliers: { damageMultiplier: 0.75, staggerMultiplier: 0.50 },
          unlockLevel: 16,
          iconPath: 'icons/skills/arcanist/thermal_shock.png',
        },
      ];

      const event = createMockEvent('POST', '/catalog/skill/versions', {
        authorization: VALID_TOKEN,
        body: { data: reactionSkill },
      });

      const result = await handler(event, {} as never, {} as never);
      const response = result as { statusCode: number; body: string };

      expect(response.statusCode).toBe(201);
    });
  });

  describe('Status Catalog - All Categories', () => {
    it('should accept status effects of all categories', async () => {
      const statusData = [
        {
          statusId: 'flame',
          displayName: 'Flame',
          description: 'Burning from fire damage.',
          category: 'dot',
          maxStacks: 3,
          dispellable: true,
          persistsThroughDeath: false,
          iconPath: 'icons/statuses/flame.png',
        },
        {
          statusId: 'stagger',
          displayName: 'Stagger',
          description: 'Staggered, briefly unable to act.',
          category: 'control',
          maxStacks: 1,
          dispellable: false,
          persistsThroughDeath: false,
          iconPath: 'icons/statuses/stagger.png',
        },
        {
          statusId: 'armor_break',
          displayName: 'Armor Break',
          description: 'Armor reduced.',
          category: 'debuff',
          maxStacks: 1,
          dispellable: true,
          persistsThroughDeath: false,
          iconPath: 'icons/statuses/armor_break.png',
        },
        {
          statusId: 'stealth',
          displayName: 'Stealth',
          description: 'Hidden from enemies.',
          category: 'buff',
          maxStacks: 1,
          dispellable: false,
          persistsThroughDeath: false,
          iconPath: 'icons/statuses/stealth.png',
        },
        {
          statusId: 'sanctuary',
          displayName: 'Sanctuary',
          description: 'Healing over time.',
          category: 'hot',
          maxStacks: 1,
          dispellable: false,
          persistsThroughDeath: false,
          iconPath: 'icons/statuses/sanctuary.png',
        },
      ];

      const event = createMockEvent('POST', '/catalog/status/versions', {
        authorization: VALID_TOKEN,
        body: { data: statusData },
      });

      const result = await handler(event, {} as never, {} as never);
      const response = result as { statusCode: number; body: string };

      expect(response.statusCode).toBe(201);
    });
  });

  describe('Element Catalog - Affinity Relationships', () => {
    it('should accept elements with strongAgainst/weakAgainst as decimals', async () => {
      const elementData = [
        {
          elementId: 'fire',
          displayName: 'Fire',
          color: '#FF4500',
          strongAgainst: { ice: 1.25, nature: 1.25 },
          weakAgainst: { fire: 0.50 },
        },
        {
          elementId: 'ice',
          displayName: 'Ice',
          color: '#00BFFF',
          strongAgainst: { lightning: 1.25, nature: 1.15 },
          weakAgainst: { fire: 0.75, ice: 0.50 },
        },
      ];

      const event = createMockEvent('POST', '/catalog/element/versions', {
        authorization: VALID_TOKEN,
        body: { data: elementData },
      });

      const result = await handler(event, {} as never, {} as never);
      const response = result as { statusCode: number; body: string };

      expect(response.statusCode).toBe(201);
    });
  });

  describe('Resonance Catalog - Party Bonuses', () => {
    it('should accept resonance with partyBonus as decimals (0.10 = 10%)', async () => {
      const resonanceData = [
        {
          resonanceId: 'valor',
          displayName: 'Valor',
          description: 'The resonance of the Vanguard.',
          partyBonus: [
            { stat: 'hp', bonusPercent: 0.10 },
            { stat: 'armor', bonusPercent: 0.08 },
          ],
        },
        {
          resonanceId: 'arcana',
          displayName: 'Arcana',
          description: 'The resonance of the Arcanist.',
          partyBonus: [
            { stat: 'spellPower', bonusPercent: 0.10 },
            { stat: 'resourcePool', bonusPercent: 0.05 },
          ],
        },
      ];

      const event = createMockEvent('POST', '/catalog/resonance/versions', {
        authorization: VALID_TOKEN,
        body: { data: resonanceData },
      });

      const result = await handler(event, {} as never, {} as never);
      const response = result as { statusCode: number; body: string };

      expect(response.statusCode).toBe(201);
    });
  });

  describe('Immutability and Version Allocation', () => {
    it('should allocate sequential versions for same catalog type', async () => {
      ddbMock.on(QueryCommand).resolves({ Items: [{ version: 5 }] });

      const event = createMockEvent('POST', '/catalog/class/versions', {
        authorization: VALID_TOKEN,
        body: { data: [{ classId: 'test' }] },
      });

      const result = await handler(event, {} as never, {} as never);
      const response = result as { statusCode: number; body: string };

      expect(response.statusCode).toBe(201);
      const body = JSON.parse(response.body);
      expect(body.version).toBe(6);
    });

    it('should return 409 on version conflict (concurrent publish race)', async () => {
      ddbMock.on(QueryCommand).resolves({ Items: [{ version: 1 }] });
      ddbMock.on(PutCommand).rejects(
        new ConditionalCheckFailedException({
          message: 'The conditional request failed',
          $metadata: {},
        })
      );

      const event = createMockEvent('POST', '/catalog/class/versions', {
        authorization: VALID_TOKEN,
        body: { data: [{ classId: 'test' }] },
      });

      const result = await handler(event, {} as never, {} as never);
      const response = result as { statusCode: number; body: string };

      expect(response.statusCode).toBe(409);
      const body = JSON.parse(response.body);
      expect(body.error).toContain('already exists');
      expect(body.error).toContain('Retry');
    });

    it('should store complete data payload in DynamoDB', async () => {
      let capturedItem: unknown = null;
      ddbMock.on(PutCommand).callsFake((input) => {
        capturedItem = input.Item;
        return {};
      });

      const classData = [
        {
          classId: 'vanguard',
          displayName: 'Vanguard',
          startingStats: { strength: 12, hp: 150 },
        },
      ];

      const event = createMockEvent('POST', '/catalog/class/versions', {
        authorization: VALID_TOKEN,
        body: { data: classData, releaseNotes: 'Test release' },
      });

      await handler(event, {} as never, {} as never);

      expect(capturedItem).toBeDefined();
      const item = capturedItem as { data: unknown; releaseNotes: string };
      expect(item.data).toEqual(classData);
      expect(item.releaseNotes).toBe('Test release');
    });
  });
});

/**
 * Full-replacement publish (MMO-25 / MMO-27).
 * mmo-admin POSTs the complete draft `data` array/object. Adds and removals
 * vs the previous published version are expressed by including or omitting
 * entries — the API does not compare to the prior version and must not reject
 * new ids or shorter arrays.
 */
describe('Full replacement add/remove payloads (MMO-25)', () => {
  beforeAll(() => {
    process.env.TABLE_NAME = 'test-table';
    process.env.USERS_TABLE_NAME = USERS_TABLE_NAME;
  });

  beforeEach(() => {
    ddbMock.reset();
    jest.clearAllMocks();
    mockAdminUser();

    mockVerifyFirebaseIdToken.mockResolvedValue(decodedToken());

    ddbMock.on(QueryCommand).resolves({ Items: [{ version: 1 }] });
    ddbMock.on(PutCommand).resolves({});
  });

  it('should accept a payload that removes entries vs the previous version', async () => {
    let capturedItem: unknown = null;
    ddbMock.on(PutCommand).callsFake((input) => {
      capturedItem = input.Item;
      return {};
    });

    const previousClasses = [
      { classId: 'vanguard', displayName: 'Vanguard' },
      { classId: 'ranger', displayName: 'Ranger' },
      { classId: 'shade', displayName: 'Shade' },
    ];
    const nextClasses = [
      { classId: 'vanguard', displayName: 'Vanguard' },
      { classId: 'ranger', displayName: 'Ranger' },
    ];

    expect(nextClasses.length).toBeLessThan(previousClasses.length);

    const event = createMockEvent('POST', '/catalog/class/versions', {
      authorization: VALID_TOKEN,
      body: {
        data: nextClasses,
        releaseNotes: 'Removed shade',
      },
    });

    const result = await handler(event, {} as never, {} as never);
    const response = result as { statusCode: number; body: string };

    expect(response.statusCode).toBe(201);
    const removedItem = capturedItem as { data: unknown[] };
    expect(removedItem.data).toEqual(nextClasses);
    expect(removedItem.data.some((row) => (row as { classId: string }).classId === 'shade')).toBe(false);
  });

  it('should accept a payload that adds a new entity id vs the previous version', async () => {
    let capturedItem: unknown = null;
    ddbMock.on(PutCommand).callsFake((input) => {
      capturedItem = input.Item;
      return {};
    });

    const nextSkills = [
      { skillId: 'vanguard_cleaving_strike', classId: 'vanguard', displayName: 'Cleaving Strike' },
      { skillId: 'vanguard_new_stance', classId: 'vanguard', displayName: 'New Stance' },
    ];

    const event = createMockEvent('POST', '/catalog/skill/versions', {
      authorization: VALID_TOKEN,
      body: {
        data: nextSkills,
        releaseNotes: 'Added vanguard_new_stance',
      },
    });

    const result = await handler(event, {} as never, {} as never);
    const response = result as { statusCode: number; body: string };

    expect(response.statusCode).toBe(201);
    expect((capturedItem as { data: unknown }).data).toEqual(nextSkills);
  });

  it('should accept a payload that both adds and removes entries', async () => {
    let capturedItem: unknown = null;
    ddbMock.on(PutCommand).callsFake((input) => {
      capturedItem = input.Item;
      return {};
    });

    const nextStatuses = [
      { statusId: 'flame', displayName: 'Flame', category: 'dot' },
      { statusId: 'new_bleed', displayName: 'Bleed', category: 'dot' },
    ];

    const event = createMockEvent('POST', '/catalog/status/versions', {
      authorization: VALID_TOKEN,
      body: {
        data: nextStatuses,
        releaseNotes: 'Removed stealth, added bleed',
      },
    });

    const result = await handler(event, {} as never, {} as never);
    const response = result as { statusCode: number; body: string };

    expect(response.statusCode).toBe(201);
    const stored = (capturedItem as { data: Array<{ statusId: string }> }).data;
    expect(stored.map((row) => row.statusId)).toEqual(['flame', 'new_bleed']);
  });

  it('should reject an empty array with 400', async () => {
    const event = createMockEvent('POST', '/catalog/element/versions', {
      authorization: VALID_TOKEN,
      body: { data: [], releaseNotes: 'Clear all elements' },
    });

    const result = await handler(event, {} as never, {} as never);
    const response = result as { statusCode: number; body: string };

    expect(response.statusCode).toBe(400);
    expect(JSON.parse(response.body).error).toContain('empty array');
  });
});

describe('Loot catalogs (MMO-83)', () => {
  beforeAll(() => {
    process.env.TABLE_NAME = 'test-table';
    process.env.USERS_TABLE_NAME = USERS_TABLE_NAME;
  });

  beforeEach(() => {
    ddbMock.reset();
    jest.clearAllMocks();
    mockAdminUser();
    mockVerifyFirebaseIdToken.mockResolvedValue(decodedToken());
    ddbMock.on(PutCommand).resolves({});
    ddbMock.on(TransactWriteCommand).resolves({});
  });

  function mockVersionAndLatest(latestData: unknown) {
    ddbMock.on(GetCommand).callsFake((input) => {
      if (input.TableName === USERS_TABLE_NAME) {
        return { Item: { uid: VALID_ACCOUNT_ID, accountType: 'admin' } };
      }
      if (input.Key?.SK === 'LATEST') {
        return { Item: { PK: 'CATALOG#item', SK: 'LATEST', version: 1 } };
      }
      if (typeof input.Key?.SK === 'string' && input.Key.SK.startsWith('VERSION#')) {
        return {
          Item: {
            PK: 'CATALOG#item',
            SK: input.Key.SK,
            version: 1,
            status: 'published',
            data: latestData,
          },
        };
      }
      return {};
    });
    ddbMock.on(QueryCommand).callsFake((input) => {
      if (input.IndexName === 'GSI2') {
        return { Items: [{ data: latestData, version: 1 }] };
      }
      return { Items: [] };
    });
  }

  it('publishes an item catalog', async () => {
    ddbMock.on(QueryCommand).resolves({ Items: [] });
    const event = createMockEvent('POST', '/catalog/item/versions', {
      authorization: VALID_TOKEN,
      body: {
        data: [
          {
            id: 'iron_shard',
            wireId: 1,
            name: 'Iron Shard',
            iconRef: 'icons/items/iron_shard.png',
            stackSize: 99,
            rarity: 'common',
          },
        ],
      },
    });
    const result = await handler(event, {} as never, {} as never);
    const response = result as { statusCode: number; body: string };
    expect(response.statusCode).toBe(201);
    expect(JSON.parse(response.body).catalogType).toBe('item');
  });

  it('rejects an item catalog with a missing wireId', async () => {
    ddbMock.on(QueryCommand).resolves({ Items: [] });
    const event = createMockEvent('POST', '/catalog/item/versions', {
      authorization: VALID_TOKEN,
      body: {
        data: [
          {
            id: 'iron_shard',
            name: 'Iron Shard',
            iconRef: 'icons/items/iron_shard.png',
            stackSize: 99,
            rarity: 'common',
          },
        ],
      },
    });
    const result = await handler(event, {} as never, {} as never);
    const response = result as { statusCode: number; body: string };
    expect(response.statusCode).toBe(400);
    expect(JSON.parse(response.body).error).toContain('wireId');
  });

  it('rejects a wireId above the i32 maximum', async () => {
    ddbMock.on(QueryCommand).resolves({ Items: [] });
    const event = createMockEvent('POST', '/catalog/item/versions', {
      authorization: VALID_TOKEN,
      body: {
        data: [
          {
            id: 'iron_shard',
            wireId: 2147483648,
            name: 'Iron Shard',
            iconRef: 'icons/items/iron_shard.png',
            stackSize: 99,
            rarity: 'common',
          },
        ],
      },
    });
    const result = await handler(event, {} as never, {} as never);
    const response = result as { statusCode: number; body: string };
    expect(response.statusCode).toBe(400);
    expect(JSON.parse(response.body).error).toContain('wireId');
    expect(JSON.parse(response.body).error).toContain('2147483647');
  });

  it('rejects an item catalog with a duplicate wireId', async () => {
    ddbMock.on(QueryCommand).resolves({ Items: [] });
    const event = createMockEvent('POST', '/catalog/item/versions', {
      authorization: VALID_TOKEN,
      body: {
        data: [
          {
            id: 'iron_shard',
            wireId: 1,
            name: 'Iron Shard',
            iconRef: 'icons/items/iron_shard.png',
            stackSize: 99,
            rarity: 'common',
          },
          {
            id: 'copper_coil',
            wireId: 1,
            name: 'Copper Coil',
            iconRef: 'icons/items/copper_coil.png',
            stackSize: 50,
            rarity: 'uncommon',
          },
        ],
      },
    });
    const result = await handler(event, {} as never, {} as never);
    const response = result as { statusCode: number; body: string };
    expect(response.statusCode).toBe(400);
    expect(JSON.parse(response.body).error).toContain('wireId');
    expect(JSON.parse(response.body).error).toContain('duplicated');
  });

  const publishedItems = [
    {
      id: 'iron_shard',
      wireId: 1,
      name: 'Iron Shard',
      iconRef: 'icons/items/iron_shard.png',
      stackSize: 99,
      rarity: 'common',
    },
    {
      id: 'copper_coil',
      wireId: 2,
      name: 'Copper Coil',
      iconRef: 'icons/items/copper_coil.png',
      stackSize: 50,
      rarity: 'uncommon',
    },
  ];

  it('rejects remapping a published wireId to a different item id', async () => {
    mockVersionAndLatest([publishedItems[0]]);
    const event = createMockEvent('POST', '/catalog/item/versions', {
      authorization: VALID_TOKEN,
      body: {
        data: [
          {
            id: 'new_ore',
            wireId: 1,
            name: 'New Ore',
            iconRef: 'icons/items/new_ore.png',
            stackSize: 99,
            rarity: 'common',
          },
        ],
      },
    });
    const result = await handler(event, {} as never, {} as never);
    const response = result as { statusCode: number; body: string };
    expect(response.statusCode).toBe(400);
    expect(JSON.parse(response.body).error).toContain('wireId 1');
    expect(JSON.parse(response.body).error).toContain('iron_shard');
    expect(JSON.parse(response.body).error).toContain('new_ore');
  });

  it('rejects changing a published item id to a different wireId', async () => {
    mockVersionAndLatest([publishedItems[0]]);
    const event = createMockEvent('POST', '/catalog/item/versions', {
      authorization: VALID_TOKEN,
      body: {
        data: [
          {
            ...publishedItems[0],
            wireId: 7,
          },
        ],
      },
    });
    const result = await handler(event, {} as never, {} as never);
    const response = result as { statusCode: number; body: string };
    expect(response.statusCode).toBe(400);
    expect(JSON.parse(response.body).error).toContain('iron_shard');
    expect(JSON.parse(response.body).error).toContain('wireId 1');
    expect(JSON.parse(response.body).error).toContain('wireId 7');
  });

  it('rejects dropping a previously published id/wireId pair', async () => {
    mockVersionAndLatest(publishedItems);
    const event = createMockEvent('POST', '/catalog/item/versions', {
      authorization: VALID_TOKEN,
      body: {
        data: [publishedItems[1]],
      },
    });
    const result = await handler(event, {} as never, {} as never);
    const response = result as { statusCode: number; body: string };
    expect(response.statusCode).toBe(400);
    expect(JSON.parse(response.body).error).toContain('iron_shard');
    expect(JSON.parse(response.body).error).toContain('wireId 1');
    expect(JSON.parse(response.body).error).toContain('retiring items is not allowed');
  });

  it('publishes a superset that keeps old pairs and adds a fresh wireId', async () => {
    mockVersionAndLatest(publishedItems);
    const event = createMockEvent('POST', '/catalog/item/versions', {
      authorization: VALID_TOKEN,
      body: {
        data: [
          ...publishedItems,
          {
            id: 'aether_crystal',
            wireId: 3,
            name: 'Aether Crystal',
            iconRef: 'icons/items/aether_crystal.png',
            stackSize: 20,
            rarity: 'rare',
          },
        ],
      },
    });
    const result = await handler(event, {} as never, {} as never);
    const response = result as { statusCode: number; body: string };
    expect(response.statusCode).toBe(201);
  });

  it('reads the latest published item catalog with ConsistentRead on the base table (MMO-87)', async () => {
    mockVersionAndLatest(publishedItems);
    const event = createMockEvent('POST', '/catalog/item/versions', {
      authorization: VALID_TOKEN,
      body: {
        data: [
          ...publishedItems,
          {
            id: 'aether_crystal',
            wireId: 3,
            name: 'Aether Crystal',
            iconRef: 'icons/items/aether_crystal.png',
            stackSize: 20,
            rarity: 'rare',
          },
        ],
      },
    });
    const result = await handler(event, {} as never, {} as never);
    const response = result as { statusCode: number; body: string };
    expect(response.statusCode).toBe(201);

    const catalogGets = ddbMock.commandCalls(GetCommand);
    const latestGet = catalogGets.find((call) => call.args[0].input.Key?.SK === 'LATEST');
    const versionGet = catalogGets.find((call) =>
      String(call.args[0].input.Key?.SK ?? '').startsWith('VERSION#')
    );

    expect(latestGet).toBeDefined();
    expect(latestGet?.args[0].input.ConsistentRead).toBe(true);
    expect(latestGet?.args[0].input.Key).toEqual({ PK: 'CATALOG#item', SK: 'LATEST' });

    expect(versionGet).toBeDefined();
    expect(versionGet?.args[0].input.ConsistentRead).toBe(true);
    expect(versionGet?.args[0].input.Key).toEqual({
      PK: 'CATALOG#item',
      SK: 'VERSION#00000001',
    });

    const gsi2Queries = ddbMock
      .commandCalls(QueryCommand)
      .filter((call) => call.args[0].input.IndexName === 'GSI2');
    expect(gsi2Queries).toHaveLength(0);

    const transact = ddbMock.commandCalls(TransactWriteCommand);
    expect(transact).toHaveLength(1);
    const transactItems = transact[0].args[0].input.TransactItems ?? [];
    const latestPut = transactItems.find((item) => item.Put?.Item?.SK === 'LATEST');
    expect(latestPut?.Put?.ConditionExpression).toBe('version = :expected');
    expect(latestPut?.Put?.ExpressionAttributeValues).toEqual({ ':expected': 1 });
  });

  it('returns 5xx when a published item row is missing data (MMO-87)', async () => {
    ddbMock.on(GetCommand).callsFake((input) => {
      if (input.TableName === USERS_TABLE_NAME) {
        return { Item: { uid: VALID_ACCOUNT_ID, accountType: 'admin' } };
      }
      if (input.Key?.SK === 'LATEST') {
        return { Item: { PK: 'CATALOG#item', SK: 'LATEST', version: 1 } };
      }
      if (typeof input.Key?.SK === 'string' && input.Key.SK.startsWith('VERSION#')) {
        return {
          Item: {
            PK: 'CATALOG#item',
            SK: input.Key.SK,
            version: 1,
            status: 'published',
          },
        };
      }
      return {};
    });
    ddbMock.on(QueryCommand).resolves({ Items: [] });

    const event = createMockEvent('POST', '/catalog/item/versions', {
      authorization: VALID_TOKEN,
      body: { data: publishedItems },
    });
    const result = await handler(event, {} as never, {} as never);
    const response = result as { statusCode: number; body: string };
    expect(response.statusCode).toBe(500);
    expect(JSON.parse(response.body).error).toBe('Published item catalog is missing data');
  });

  it('returns 5xx when a published item row has unparsable data (MMO-87)', async () => {
    mockVersionAndLatest('not-an-array');
    const event = createMockEvent('POST', '/catalog/item/versions', {
      authorization: VALID_TOKEN,
      body: { data: publishedItems },
    });
    const result = await handler(event, {} as never, {} as never);
    const response = result as { statusCode: number; body: string };
    expect(response.statusCode).toBe(500);
    expect(JSON.parse(response.body).error).toBe('Published item catalog data is unreadable');
  });

  it('uses a consistent base-table query when the LATEST pointer is missing (MMO-87)', async () => {
    ddbMock.on(GetCommand).callsFake((input) => {
      if (input.TableName === USERS_TABLE_NAME) {
        return { Item: { uid: VALID_ACCOUNT_ID, accountType: 'admin' } };
      }
      return {};
    });
    ddbMock.on(QueryCommand).callsFake((input) => {
      if (input.ConsistentRead === true && input.IndexName === undefined) {
        return {
          Items: [{ data: publishedItems, version: 1, status: 'published' }],
        };
      }
      return { Items: [{ version: 1 }] };
    });

    const event = createMockEvent('POST', '/catalog/item/versions', {
      authorization: VALID_TOKEN,
      body: { data: [publishedItems[1]] },
    });
    const result = await handler(event, {} as never, {} as never);
    const response = result as { statusCode: number; body: string };
    expect(response.statusCode).toBe(400);
    expect(JSON.parse(response.body).error).toContain('iron_shard');

    const fallbackQuery = ddbMock.commandCalls(QueryCommand).find((call) => {
      const input = call.args[0].input;
      return input.ConsistentRead === true && input.IndexName === undefined;
    });
    expect(fallbackQuery).toBeDefined();
    expect(fallbackQuery?.args[0].input.KeyConditionExpression).toContain('PK');
    expect(fallbackQuery?.args[0].input.ExpressionAttributeValues).toEqual({
      ':pk': 'CATALOG#item',
      ':skPrefix': 'VERSION#',
    });
  });

  it('follows LastEvaluatedKey on the fallback VERSION# query (MMO-89)', async () => {
    const pageKey = { PK: 'CATALOG#item', SK: 'VERSION#00000002' };
    ddbMock.on(GetCommand).callsFake((input) => {
      if (input.TableName === USERS_TABLE_NAME) {
        return { Item: { uid: VALID_ACCOUNT_ID, accountType: 'admin' } };
      }
      return {};
    });
    ddbMock.on(QueryCommand).callsFake((input) => {
      if (input.ConsistentRead === true && input.IndexName === undefined) {
        if (!input.ExclusiveStartKey) {
          return {
            Items: [{ version: 2, status: 'draft', SK: 'VERSION#00000002' }],
            LastEvaluatedKey: pageKey,
          };
        }
        return {
          Items: [{ data: publishedItems, version: 1, status: 'published' }],
        };
      }
      return { Items: [{ version: 1 }] };
    });

    const event = createMockEvent('POST', '/catalog/item/versions', {
      authorization: VALID_TOKEN,
      body: { data: [publishedItems[1]] },
    });
    const result = await handler(event, {} as never, {} as never);
    const response = result as { statusCode: number; body: string };
    expect(response.statusCode).toBe(400);
    expect(JSON.parse(response.body).error).toContain('iron_shard');
    expect(JSON.parse(response.body).error).toContain('retiring items is not allowed');

    const fallbackQueries = ddbMock.commandCalls(QueryCommand).filter((call) => {
      const input = call.args[0].input;
      return input.ConsistentRead === true && input.IndexName === undefined;
    });
    expect(fallbackQueries).toHaveLength(2);
    expect(fallbackQueries[0].args[0].input.ExclusiveStartKey).toBeUndefined();
    expect(fallbackQueries[1].args[0].input.ExclusiveStartKey).toEqual(pageKey);
  });

  it('uses attribute_not_exists on LATEST for the first item publish (MMO-89)', async () => {
    ddbMock.on(QueryCommand).resolves({ Items: [] });
    const event = createMockEvent('POST', '/catalog/item/versions', {
      authorization: VALID_TOKEN,
      body: { data: [publishedItems[0]] },
    });
    const result = await handler(event, {} as never, {} as never);
    const response = result as { statusCode: number; body: string };
    expect(response.statusCode).toBe(201);

    const transact = ddbMock.commandCalls(TransactWriteCommand);
    expect(transact).toHaveLength(1);
    const transactItems = transact[0].args[0].input.TransactItems ?? [];
    const latestPut = transactItems.find((item) => item.Put?.Item?.SK === 'LATEST');
    expect(latestPut?.Put?.ConditionExpression).toBe('attribute_not_exists(PK)');
    expect(latestPut?.Put?.ExpressionAttributeValues).toBeUndefined();
  });

  it('returns 409 when an item TransactWrite is cancelled by a condition failure (MMO-89)', async () => {
    ddbMock.on(QueryCommand).resolves({ Items: [] });
    ddbMock.on(TransactWriteCommand).rejects(
      itemTransactCanceled([
        { Code: 'ConditionalCheckFailed', Message: 'The conditional request failed' },
        { Code: 'None' },
      ])
    );

    const event = createMockEvent('POST', '/catalog/item/versions', {
      authorization: VALID_TOKEN,
      body: { data: [publishedItems[0]] },
    });
    const result = await handler(event, {} as never, {} as never);
    const response = result as { statusCode: number; body: string };
    expect(response.statusCode).toBe(409);
    expect(JSON.parse(response.body).error).toContain('already exists');
    expect(JSON.parse(response.body).error).toContain('Retry');
  });

  it('returns 409 when an item TransactWrite is cancelled by a transaction conflict (MMO-89)', async () => {
    ddbMock.on(QueryCommand).resolves({ Items: [] });
    ddbMock.on(TransactWriteCommand).rejects(
      itemTransactCanceled([
        { Code: 'TransactionConflict', Message: 'Transaction is ongoing for the item' },
        { Code: 'None' },
      ])
    );

    const event = createMockEvent('POST', '/catalog/item/versions', {
      authorization: VALID_TOKEN,
      body: { data: [publishedItems[0]] },
    });
    const result = await handler(event, {} as never, {} as never);
    const response = result as { statusCode: number; body: string };
    expect(response.statusCode).toBe(409);
    expect(JSON.parse(response.body).error).toContain('already exists');
  });

  it('does not return 409 when an item TransactWrite is cancelled for a non-condition reason (MMO-89)', async () => {
    ddbMock.on(QueryCommand).resolves({ Items: [] });
    ddbMock.on(TransactWriteCommand).rejects(
      itemTransactCanceled([
        { Code: 'ValidationError', Message: 'One or more parameter values were invalid' },
        { Code: 'None' },
      ])
    );

    const event = createMockEvent('POST', '/catalog/item/versions', {
      authorization: VALID_TOKEN,
      body: { data: [publishedItems[0]] },
    });
    const result = await handler(event, {} as never, {} as never);
    const response = result as { statusCode: number; body: string };
    expect(response.statusCode).toBe(500);
    expect(response.statusCode).not.toBe(409);
    expect(JSON.parse(response.body).error).toBe(
      'Transaction cancelled, please refer cancellation reasons for specific reasons'
    );
  });

  it('returns 409 naming the LATEST pointer check when that condition fails (MMO-92)', async () => {
    mockVersionAndLatest(publishedItems);
    ddbMock.on(TransactWriteCommand).rejects(
      itemTransactCanceled([
        { Code: 'None' },
        { Code: 'ConditionalCheckFailed', Message: 'The conditional request failed' },
      ])
    );

    const event = createMockEvent('POST', '/catalog/item/versions', {
      authorization: VALID_TOKEN,
      body: {
        data: [
          ...publishedItems,
          {
            id: 'aether_crystal',
            wireId: 3,
            name: 'Aether Crystal',
            iconRef: 'icons/items/aether_crystal.png',
            stackSize: 20,
            rarity: 'rare',
          },
        ],
      },
    });
    const result = await handler(event, {} as never, {} as never);
    const response = result as { statusCode: number; body: string };
    expect(response.statusCode).toBe(409);
    expect(JSON.parse(response.body).error).toContain('LATEST pointer check failed');
    expect(JSON.parse(response.body).error).not.toContain('already exists');
  });

  it('returns 500 when LATEST points at a non-published version (MMO-92)', async () => {
    ddbMock.on(GetCommand).callsFake((input) => {
      if (input.TableName === USERS_TABLE_NAME) {
        return { Item: { uid: VALID_ACCOUNT_ID, accountType: 'admin' } };
      }
      if (input.Key?.SK === 'LATEST') {
        return { Item: { PK: 'CATALOG#item', SK: 'LATEST', version: 1 } };
      }
      if (typeof input.Key?.SK === 'string' && input.Key.SK.startsWith('VERSION#')) {
        return {
          Item: {
            PK: 'CATALOG#item',
            SK: input.Key.SK,
            version: 1,
            status: 'draft',
            data: publishedItems,
          },
        };
      }
      return {};
    });
    ddbMock.on(QueryCommand).resolves({ Items: [] });

    const event = createMockEvent('POST', '/catalog/item/versions', {
      authorization: VALID_TOKEN,
      body: { data: publishedItems },
    });
    const result = await handler(event, {} as never, {} as never);
    const response = result as { statusCode: number; body: string };
    expect(response.statusCode).toBe(500);
    expect(JSON.parse(response.body).error).toBe(
      'LATEST pointer does not point at a published version'
    );
  });

  it('rejects a drop-table entry with an unknown item id', async () => {
    mockVersionAndLatest([{ id: 'iron_shard' }]);
    const event = createMockEvent('POST', '/catalog/drop-table/versions', {
      authorization: VALID_TOKEN,
      body: {
        data: [
          {
            id: 'bad_table',
            entries: [
              { itemId: 'ghost_shard', chance: 0.5, minQuantity: 1, maxQuantity: 1 },
            ],
          },
        ],
      },
    });
    const result = await handler(event, {} as never, {} as never);
    const response = result as { statusCode: number; body: string };
    expect(response.statusCode).toBe(400);
    expect(JSON.parse(response.body).error).toContain('ghost_shard');
    expect(JSON.parse(response.body).error).toContain('latest published item catalog');
  });

  it('rejects drop-table publish when no item catalog exists', async () => {
    ddbMock.on(QueryCommand).callsFake((input) => {
      if (input.IndexName === 'GSI2') {
        return { Items: [] };
      }
      return { Items: [] };
    });
    const event = createMockEvent('POST', '/catalog/drop-table/versions', {
      authorization: VALID_TOKEN,
      body: {
        data: [
          {
            id: 'rustback_drops',
            entries: [
              { itemId: 'iron_shard', chance: 0.8, minQuantity: 1, maxQuantity: 3 },
            ],
          },
        ],
      },
    });
    const result = await handler(event, {} as never, {} as never);
    const response = result as { statusCode: number; body: string };
    expect(response.statusCode).toBe(400);
    expect(JSON.parse(response.body).error).toContain('no published item catalog');
  });

  it('publishes a drop-table when item ids exist in the latest item catalog', async () => {
    mockVersionAndLatest([{ id: 'iron_shard' }, { id: 'copper_coil' }]);
    const event = createMockEvent('POST', '/catalog/drop-table/versions', {
      authorization: VALID_TOKEN,
      body: {
        data: [
          {
            id: 'rustback_drops',
            entries: [
              { itemId: 'iron_shard', chance: 0.8, minQuantity: 1, maxQuantity: 3 },
            ],
          },
        ],
      },
    });
    const result = await handler(event, {} as never, {} as never);
    const response = result as { statusCode: number; body: string };
    expect(response.statusCode).toBe(201);
  });

  it('rejects a monster with an unknown dropTableId', async () => {
    mockVersionAndLatest([{ id: 'rustback_drops' }]);
    const event = createMockEvent('POST', '/catalog/monster/versions', {
      authorization: VALID_TOKEN,
      body: {
        data: [
          {
            id: 'lost_spawn',
            name: 'Lost Spawn',
            dropTableId: 'missing_table',
            xpReward: 25,
            moneyReward: 5,
          },
        ],
      },
    });
    const result = await handler(event, {} as never, {} as never);
    const response = result as { statusCode: number; body: string };
    expect(response.statusCode).toBe(400);
    expect(JSON.parse(response.body).error).toContain('missing_table');
    expect(JSON.parse(response.body).error).toContain('latest published drop-table catalog');
  });
});
