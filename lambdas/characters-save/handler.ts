/**
 * Character by-id Lambda — MMO-57 / MMO-64
 *
 * GET  /characters/{characterId}              player JWT, or ZoneServer S2S
 * GET  /characters/{characterId}?accountId=   ZoneServer S2S (ticket uid)
 * PUT  /characters/{characterId}              ZoneServer S2S only
 *
 * Ownership: stored accountId must equal the caller uid.
 *
 * - GET player: uid from verified Firebase / game-session JWT (never query).
 * - GET/PUT ZoneServer: X-Internal-Api-Key compared in constant time to
 *   Secrets Manager JSON field `apiKey` (INTERNAL_SAVE_API_SECRET_ARN).
 *   GET uid = query accountId. PUT uid = body accountId (ticket uid).
 * - PUT is not a player write path. JWT-only PUT → 401.
 * - Body cannot change stored accountId or name (GSI1PK stays NAME#{existing}).
 *
 * PUT uses DynamoDB ConditionExpression
 * `attribute_exists(PK) AND attribute_exists(SK) AND accountId = :uid`.
 * GET/PUT mismatch or not under this uid → 403
 * `{ error: "Character is not owned by this account" }`.
 *
 * Missing/invalid internal key or JWT → 401. If the secret cannot be read or
 * has no apiKey, fail closed (500, no write). Tokens and keys are never logged.
 */

import { APIGatewayProxyHandlerV2 } from 'aws-lambda';
import {
  GetSecretValueCommand,
  SecretsManagerClient,
} from '@aws-sdk/client-secrets-manager';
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
import {
  isDevStarterInventoryEnabled,
  logDevStarterGrant,
  mergeDevStarterInventory,
} from '../shared/dev-starter-inventory';
import { CharacterRecord, normalizeInventory, validateInventory } from '../shared/models';

type JwtAuth = { ok: true; via: 'jwt'; accountId: string };
type InternalAuth = { ok: true; via: 'internal' };
type AuthFailure = { ok: false; status: 401 | 500; message: string };
type AuthResult = JwtAuth | InternalAuth | AuthFailure;

const secretsClient = new SecretsManagerClient({});
const DEFAULT_CACHE_TTL_MS = 60_000;

let cachedApiKey: string | null = null;
let cachedAtMs = 0;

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

function cacheTtlMs(): number {
  const parsed = Number(process.env.INTERNAL_SAVE_API_KEY_CACHE_TTL_MS ?? DEFAULT_CACHE_TTL_MS);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return DEFAULT_CACHE_TTL_MS;
  }
  return parsed;
}

/** Test-only: drop the in-process cache. */
export function resetInternalSaveApiKeyCache(): void {
  cachedApiKey = null;
  cachedAtMs = 0;
}

/**
 * Load JSON field `apiKey` from Secrets Manager. Cached in module scope with a
 * short TTL so a rotated key is picked up. Never logs the key.
 */
export async function getInternalSaveApiKey(): Promise<string> {
  const now = Date.now();
  if (cachedApiKey && now - cachedAtMs < cacheTtlMs()) {
    return cachedApiKey;
  }

  const secretArn = process.env.INTERNAL_SAVE_API_SECRET_ARN;
  if (!secretArn) {
    throw new Error('INTERNAL_SAVE_API_SECRET_ARN is not configured');
  }

  const response = await secretsClient.send(
    new GetSecretValueCommand({ SecretId: secretArn })
  );

  if (!response.SecretString) {
    throw new Error('Internal save API key secret is empty');
  }

  let parsed: { apiKey?: unknown };
  try {
    parsed = JSON.parse(response.SecretString) as { apiKey?: unknown };
  } catch {
    throw new Error('Internal save API key secret is not valid JSON');
  }

  if (typeof parsed.apiKey !== 'string' || parsed.apiKey.length === 0) {
    throw new Error('Internal save API key JSON must contain an "apiKey" field');
  }

  cachedApiKey = parsed.apiKey;
  cachedAtMs = now;
  return cachedApiKey;
}

async function acceptInternalKey(providedKey: string): Promise<boolean | 'unavailable'> {
  try {
    const configuredKey = await getInternalSaveApiKey();
    return timingSafeEqualString(providedKey, configuredKey);
  } catch (err) {
    console.error('Failed to load internal save API key from Secrets Manager', err);
    return 'unavailable';
  }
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
    const accepted = await acceptInternalKey(providedKey);
    if (accepted === 'unavailable') {
      return { ok: false, status: 500, message: 'Internal server error' };
    }
    if (!accepted) {
      return { ok: false, status: 401, message: 'Invalid internal API key' };
    }
    return { ok: true, via: 'internal' };
  }

  if (providedKey !== undefined) {
    const accepted = await acceptInternalKey(providedKey);
    if (accepted === 'unavailable') {
      return { ok: false, status: 500, message: 'Internal server error' };
    }
    if (!accepted) {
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
      if (auth.status === 500) {
        return serverError(auth.message);
      }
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
      if ('inventory' in patch) {
        const inventoryError = validateInventory(patch.inventory);
        if (inventoryError) {
          return badRequest(inventoryError);
        }
      }

      // Non-prod: merge starter swords into the request inventory so a
      // ZoneServer session that loaded before the grant cannot wipe them.
      // Prod (flag off) still persists the raw patch inventory unchanged.
      let inventory = Array.isArray(patch.inventory)
        ? patch.inventory
        : normalizeInventory(existing.inventory);
      if (isDevStarterInventoryEnabled() && Array.isArray(patch.inventory)) {
        const merged = mergeDevStarterInventory(patch.inventory);
        inventory = merged.inventory;
        logDevStarterGrant(merged.granted);
      }

      const updated = await saveCharacter(
        {
          ...existing,
          ...patch,
          characterId,
          accountId: existing.accountId,
          name: existing.name,
          createdAt: existing.createdAt,
          inventory,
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
