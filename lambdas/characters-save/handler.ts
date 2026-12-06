/**
 * Character by-id Lambda — MMO-57
 *
 * GET  /characters/{characterId}              player JWT, or ZoneServer S2S
 * GET  /characters/{characterId}?accountId=   ZoneServer S2S (ticket uid)
 * PUT  /characters/{characterId}              ZoneServer S2S only
 *
 * Ownership: stored accountId must equal the caller uid.
 *
 * - GET player: uid from verified Firebase / game-session JWT (never query).
 * - GET/PUT ZoneServer: X-Internal-Api-Key compared in constant time.
 *   GET uid = query accountId. PUT uid = body accountId (ticket uid).
 * - PUT is not a player write path. JWT-only PUT → 401.
 * - Body cannot change stored accountId or name (GSI1PK stays NAME#{existing}).
 *
 * PUT uses DynamoDB ConditionExpression
 * `attribute_exists(PK) AND attribute_exists(SK) AND accountId = :uid`.
 * GET/PUT mismatch or not under this uid → 403
 * `{ error: "Character is not owned by this account" }`.
 *
 * Missing/invalid internal key or JWT → 401. Tokens and keys are never logged.
 */

import { APIGatewayProxyHandlerV2 } from 'aws-lambda';
import { verifyFirebaseIdToken, verifyGameSessionToken } from '../shared/auth';
import {
  CharacterOwnershipError,
  getCharacter,
  saveCharacter,
} from '../shared/dynamo';
import {
  badRequest,
  forbidden,
  getBearerToken,
  json,
  notFound,
  readHeader,
  serverError,
  timingSafeEqualString,
  unauthorized,
} from '../shared/http';
import { CharacterRecord } from '../shared/models';

type JwtAuth = { ok: true; via: 'jwt'; accountId: string };
type InternalAuth = { ok: true; via: 'internal' };
type AuthFailure = { ok: false; status: 401; message: string };
type AuthResult = JwtAuth | InternalAuth | AuthFailure;

const BY_ID_PATH = /^\/characters\/([^/]+)$/;
const NOT_OWNED = 'Character is not owned by this account';

function characterIdFromEvent(
  event: Parameters<APIGatewayProxyHandlerV2>[0]
): string | undefined {
  const fromParams = event.pathParameters?.characterId?.trim();
  if (fromParams) {
    return fromParams;
  }
  return event.rawPath.match(BY_ID_PATH)?.[1];
}

function queryAccountId(
  event: Parameters<APIGatewayProxyHandlerV2>[0]
): string | undefined {
  const value =
    event.queryStringParameters?.accountId ??
    event.queryStringParameters?.accountid;
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function internalKeyAccepted(providedKey: string): boolean {
  const configuredKey = process.env.INTERNAL_SAVE_API_KEY;
  if (!configuredKey) {
    return false;
  }
  return timingSafeEqualString(providedKey, configuredKey);
}

/**
 * PUT is S2S-only (internal key). GET accepts the internal key or a Bearer JWT.
 */
async function authenticate(
  event: Parameters<APIGatewayProxyHandlerV2>[0],
  method: string
): Promise<AuthResult> {
  const providedKey = readHeader(event.headers, 'x-internal-api-key');
  if (method === 'PUT') {
    if (providedKey === undefined) {
      return { ok: false, status: 401, message: 'X-Internal-Api-Key is required' };
    }
    if (!internalKeyAccepted(providedKey)) {
      return { ok: false, status: 401, message: 'Invalid internal API key' };
    }
    return { ok: true, via: 'internal' };
  }

  if (providedKey !== undefined) {
    if (!internalKeyAccepted(providedKey)) {
      return { ok: false, status: 401, message: 'Invalid internal API key' };
    }
    return { ok: true, via: 'internal' };
  }

  const token = getBearerToken(readHeader(event.headers, 'authorization'));
  if (!token) {
    return {
      ok: false,
      status: 401,
      message: 'X-Internal-Api-Key or a valid Firebase / game session token is required',
    };
  }

  try {
    const claims = await verifyGameSessionToken(token);
    if (claims.accountId) {
      return { ok: true, via: 'jwt', accountId: claims.accountId };
    }
  } catch {
    // Fall through to Firebase ID token
  }

  try {
    const decoded = await verifyFirebaseIdToken(token);
    return { ok: true, via: 'jwt', accountId: decoded.uid };
  } catch {
    return {
      ok: false,
      status: 401,
      message: 'X-Internal-Api-Key or a valid Firebase / game session token is required',
    };
  }
}

function stripIdentityFields(
  payload: Partial<CharacterRecord> & Record<string, unknown>
): Partial<CharacterRecord> {
  const {
    accountId: _accountId,
    characterId: _characterId,
    name: _name,
    PK: _pk,
    SK: _sk,
    GSI1PK: _gsi1pk,
    GSI1SK: _gsi1sk,
    GSI2PK: _gsi2pk,
    GSI2SK: _gsi2sk,
    createdAt: _createdAt,
    ...rest
  } = payload;
  return rest as Partial<CharacterRecord>;
}

function notOwned() {
  return forbidden(NOT_OWNED);
}

export const handler: APIGatewayProxyHandlerV2 = async (event) => {
  try {
    const method = event.requestContext.http.method;
    const characterId = characterIdFromEvent(event);
    if (!characterId) {
      return badRequest('Missing characterId');
    }

    const auth = await authenticate(event, method);
    if (!auth.ok) {
      return unauthorized(auth.message);
    }

    if (method === 'GET') {
      let accountId: string;
      if (auth.via === 'internal') {
        const fromQuery = queryAccountId(event);
        if (!fromQuery) {
          return badRequest('accountId query parameter is required');
        }
        accountId = fromQuery;
      } else {
        accountId = auth.accountId;
      }

      const character = await getCharacter(accountId, characterId);
      if (!character || character.accountId !== accountId) {
        return notOwned();
      }
      return json(200, { character });
    }

    if (method === 'PUT') {
      const rawBody =
        event.body && event.isBase64Encoded
          ? Buffer.from(event.body, 'base64').toString('utf8')
          : event.body;

      if (!rawBody) {
        return badRequest('Missing body');
      }

      let payload: Partial<CharacterRecord> & Record<string, unknown>;
      try {
        payload = JSON.parse(rawBody) as Partial<CharacterRecord> &
          Record<string, unknown>;
      } catch {
        return badRequest('Body must be valid JSON');
      }

      if (auth.via !== 'internal') {
        return unauthorized('X-Internal-Api-Key is required');
      }

      const fromBody =
        typeof payload.accountId === 'string' ? payload.accountId.trim() : '';
      if (!fromBody) {
        return badRequest('accountId is required');
      }
      const accountId = fromBody;

      const existing = await getCharacter(accountId, characterId);
      if (!existing || existing.accountId !== accountId) {
        return notOwned();
      }

      const patch = stripIdentityFields(payload);
      const updated = await saveCharacter(
        {
          ...existing,
          ...patch,
          characterId,
          accountId: existing.accountId,
          name: existing.name,
          createdAt: existing.createdAt,
        },
        existing.accountId
      );

      return json(200, { character: updated });
    }

    return notFound('Route not found');
  } catch (err) {
    if (err instanceof CharacterOwnershipError) {
      return forbidden(err.message);
    }
    console.error('characters-save failed', err);
    return serverError(err instanceof Error ? err.message : undefined);
  }
};
