/**
 * Catalog Write Lambda Handler - MMO-7 / MMO-27
 *
 * Authenticated APIs for publishing new catalog versions.
 * Requires a Firebase ID token whose uid has accountType === 'admin'
 * in the users table. A missing row is treated as player.
 *
 * Endpoints:
 * - POST /catalog/{catalogType}/versions - Create and publish a new catalog version
 *
 * Design:
 * - Published versions are IMMUTABLE; attempts to overwrite return 409 Conflict
 * - Each publish automatically allocates the next version number
 * - Firebase JWT required; missing/invalid/expired → 401
 * - Users-table accountType === 'admin' required; missing row or player → 403
 * - Body is a full replacement payload (adds and removals vs the previous version).
 *   Item catalogs are an exception: published id ↔ wireId pairs are sticky;
 *   omitting or remapping them is rejected with 400. Retiring items is not allowed.
 * - Empty `data` arrays are rejected with 400
 */

import { APIGatewayProxyHandlerV2 } from 'aws-lambda';
import { DynamoDBClient, ConditionalCheckFailedException } from '@aws-sdk/client-dynamodb';
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
} from '@aws-sdk/lib-dynamodb';
import {
  json,
  badRequest,
  unauthorized,
  forbidden,
  notFound,
  serverError,
  getBearerToken,
  parseJsonBody,
} from '../shared/http';
import { verifyFirebaseIdToken } from '../shared/auth';
import {
  collectDropTableIds,
  collectItemIds,
  validateDropTableCatalog,
  validateItemCatalog,
  validateItemWireIdStability,
  validateMonsterCatalog,
} from '../../lib/game-metadata/validation';

const client = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const tableName = process.env.TABLE_NAME!;

type AccountType = 'player' | 'admin';

const CATALOG_TYPES = [
  'combat-constants',
  'class',
  'skill',
  'status',
  'element',
  'resonance',
  'item',
  'monster',
  'drop-table',
] as const;

type CatalogType = (typeof CATALOG_TYPES)[number];

const SKILL_EFFECTS = ['damage', 'heal'] as const;

function isCatalogType(value: string): value is CatalogType {
  return CATALOG_TYPES.includes(value as CatalogType);
}

function isSkillEffect(value: unknown): value is (typeof SKILL_EFFECTS)[number] {
  return typeof value === 'string' && (SKILL_EFFECTS as readonly string[]).includes(value);
}

function catalogPk(catalogType: string): string {
  return `CATALOG#${catalogType}`;
}

function versionSk(version: number): string {
  return `VERSION#${version.toString().padStart(8, '0')}`;
}

function gsi2Pk(status: 'published' | 'draft'): string {
  return `CATALOG#${status.toUpperCase()}`;
}

function gsi2Sk(catalogType: string, version: number): string {
  return `${catalogType}#VERSION#${version.toString().padStart(8, '0')}`;
}

export interface PublishCatalogRequest {
  data: unknown;
  releaseNotes?: string;
}

export interface PublishedCatalogResponse {
  catalogType: string;
  version: number;
  status: 'published';
  createdAt: string;
  publishedAt: string;
  createdBy: string;
  releaseNotes?: string;
}

type AuthSuccess = { ok: true; accountId: string };
type AuthFailure = { ok: false; status: 401 | 403; message: string };

/**
 * Look up accountType for a Firebase uid.
 * Missing row, missing table name, or any value other than 'admin' → player.
 */
async function lookupAccountType(uid: string): Promise<AccountType> {
  const usersTableName = process.env.USERS_TABLE_NAME;
  if (!usersTableName) {
    return 'player';
  }

  const result = await client.send(
    new GetCommand({
      TableName: usersTableName,
      Key: { uid },
    })
  );

  return result.Item?.accountType === 'admin' ? 'admin' : 'player';
}

/**
 * Verify Firebase JWT from Authorization header, then require users-table admin.
 * 401: missing Bearer token or verifyIdToken failed (signature / aud / iss / expiry).
 * 403: token is valid but the uid is not admin (no row or accountType !== 'admin').
 */
async function authenticateRequest(
  authorizationHeader?: string
): Promise<AuthSuccess | AuthFailure> {
  const token = getBearerToken(authorizationHeader);
  if (!token) {
    return { ok: false, status: 401, message: 'Valid Firebase ID token required' };
  }

  let uid: string;
  try {
    const decoded = await verifyFirebaseIdToken(token);
    uid = decoded.uid;
  } catch {
    return { ok: false, status: 401, message: 'Valid Firebase ID token required' };
  }

  const accountType = await lookupAccountType(uid);
  if (accountType !== 'admin') {
    return { ok: false, status: 403, message: 'Account is not admin' };
  }

  return { ok: true, accountId: uid };
}

function readAuthorizationHeader(
  headers?: Record<string, string | undefined>
): string | undefined {
  if (!headers) {
    return undefined;
  }
  return headers.authorization ?? headers.Authorization;
}

/**
 * Get the next available version number for a catalog type.
 * Queries all existing versions and returns max + 1.
 */
async function getNextVersionNumber(catalogType: CatalogType): Promise<number> {
  const result = await client.send(
    new QueryCommand({
      TableName: tableName,
      KeyConditionExpression: 'PK = :pk AND begins_with(SK, :skPrefix)',
      ExpressionAttributeValues: {
        ':pk': catalogPk(catalogType),
        ':skPrefix': 'VERSION#',
      },
      ScanIndexForward: false,
      Limit: 1,
      ProjectionExpression: 'version',
    })
  );

  if (!result.Items || result.Items.length === 0) {
    return 1;
  }

  return (result.Items[0].version as number) + 1;
}

/**
 * Publish a new catalog version.
 * Allocates the next version number and publishes immediately.
 * Uses conditional write to prevent race conditions.
 */
async function publishNewCatalogVersion(
  catalogType: CatalogType,
  data: unknown,
  createdBy: string,
  releaseNotes?: string
): Promise<PublishedCatalogResponse> {
  const now = new Date().toISOString();
  const version = await getNextVersionNumber(catalogType);

  const catalogItem = {
    PK: catalogPk(catalogType),
    SK: versionSk(version),
    GSI2PK: gsi2Pk('published'),
    GSI2SK: gsi2Sk(catalogType, version),
    catalogType,
    version,
    status: 'published' as const,
    createdAt: now,
    publishedAt: now,
    createdBy,
    releaseNotes,
    data,
  };

  try {
    await client.send(
      new PutCommand({
        TableName: tableName,
        Item: catalogItem,
        ConditionExpression: 'attribute_not_exists(PK) AND attribute_not_exists(SK)',
      })
    );
  } catch (err) {
    if (err instanceof ConditionalCheckFailedException) {
      throw new VersionConflictError(catalogType, version);
    }
    throw err;
  }

  return {
    catalogType,
    version,
    status: 'published',
    createdAt: now,
    publishedAt: now,
    createdBy,
    releaseNotes,
  };
}

class VersionConflictError extends Error {
  constructor(
    public catalogType: string,
    public version: number
  ) {
    super(`Version ${version} already exists for ${catalogType}`);
    this.name = 'VersionConflictError';
  }
}

/**
 * Latest published catalog `data` for a type, or null if none exists.
 * Used to resolve cross-catalog ids (drop-table → item, monster → drop-table)
 * and to enforce sticky item id ↔ wireId pairs against the latest published
 * item catalog.
 */
async function getLatestPublishedCatalogData(
  catalogType: CatalogType
): Promise<unknown | null> {
  const result = await client.send(
    new QueryCommand({
      TableName: tableName,
      IndexName: 'GSI2',
      KeyConditionExpression: 'GSI2PK = :gsi2pk AND begins_with(GSI2SK, :prefix)',
      ExpressionAttributeValues: {
        ':gsi2pk': gsi2Pk('published'),
        ':prefix': `${catalogType}#VERSION#`,
      },
      ScanIndexForward: false,
      Limit: 1,
    })
  );

  if (!result.Items || result.Items.length === 0) {
    return null;
  }
  return result.Items[0].data ?? null;
}

/**
 * Validate catalog data has basic structure (and loot cross-catalog refs).
 * Returns error message if invalid, null if valid.
 */
async function validateCatalogData(
  catalogType: CatalogType,
  data: unknown
): Promise<string | null> {
  if (data === null || data === undefined) {
    return 'Catalog data is required';
  }

  switch (catalogType) {
    case 'combat-constants':
      if (typeof data !== 'object' || Array.isArray(data)) {
        return 'combat-constants data must be an object';
      }
      break;

    case 'class':
    case 'skill':
    case 'status':
    case 'element':
    case 'resonance':
      if (!Array.isArray(data)) {
        return `${catalogType} data must be an array`;
      }
      if (data.length === 0) {
        return `${catalogType} data must not be an empty array`;
      }
      if (catalogType === 'skill') {
        return validateSkillEffects(data);
      }
      break;

    case 'item': {
      const structural = validateItemCatalog(data);
      if (structural) {
        return structural;
      }
      const previous = await getLatestPublishedCatalogData('item');
      if (previous === null) {
        return null;
      }
      return validateItemWireIdStability(previous, data);
    }

    case 'drop-table': {
      if (!Array.isArray(data)) {
        return 'drop-table data must be an array';
      }
      if (data.length === 0) {
        return 'drop-table data must not be an empty array';
      }
      const itemData = await getLatestPublishedCatalogData('item');
      if (itemData === null) {
        return 'Cannot validate drop-table itemId references because no published item catalog exists';
      }
      return validateDropTableCatalog(data, collectItemIds(itemData));
    }

    case 'monster': {
      if (!Array.isArray(data)) {
        return 'monster data must be an array';
      }
      if (data.length === 0) {
        return 'monster data must not be an empty array';
      }
      const dropTableData = await getLatestPublishedCatalogData('drop-table');
      if (dropTableData === null) {
        return 'Cannot validate monster dropTableId references because no published drop-table catalog exists';
      }
      return validateMonsterCatalog(data, collectDropTableIds(dropTableData));
    }
  }

  return null;
}

/**
 * Validate optional skill `effect` (MMO-73).
 * Absent is allowed (defaults to "damage"). Other values are rejected.
 * Does not rewrite the payload — published versions store what was posted.
 */
function validateSkillEffects(data: unknown[]): string | null {
  for (let i = 0; i < data.length; i++) {
    const skill = data[i];
    if (skill === null || typeof skill !== 'object' || Array.isArray(skill)) {
      continue;
    }
    const effect = (skill as { effect?: unknown }).effect;
    if (effect === undefined) {
      continue;
    }
    if (!isSkillEffect(effect)) {
      return `skill[${i}].effect must be one of: ${SKILL_EFFECTS.join(', ')}`;
    }
  }
  return null;
}

export const handler: APIGatewayProxyHandlerV2 = async (event) => {
  try {
    const method = event.requestContext.http.method;
    const path = event.rawPath;

    const auth = await authenticateRequest(readAuthorizationHeader(event.headers));
    if (!auth.ok) {
      return auth.status === 403 ? forbidden(auth.message) : unauthorized(auth.message);
    }

    const publishMatch = path.match(/^\/catalog\/([^/]+)\/versions$/);
    if (publishMatch && method === 'POST') {
      const catalogType = publishMatch[1];

      if (!isCatalogType(catalogType)) {
        return badRequest(
          `Invalid catalog type: ${catalogType}. Valid types: ${CATALOG_TYPES.join(', ')}`
        );
      }

      const body = parseJsonBody<PublishCatalogRequest>(event.body);
      if (!body) {
        return badRequest('Request body must be valid JSON');
      }

      const validationError = await validateCatalogData(catalogType, body.data);
      if (validationError) {
        return badRequest(validationError);
      }

      try {
        const result = await publishNewCatalogVersion(
          catalogType,
          body.data,
          auth.accountId,
          body.releaseNotes
        );
        return json(201, result);
      } catch (err) {
        if (err instanceof VersionConflictError) {
          return json(409, {
            error: `Version ${err.version} already exists for ${err.catalogType}. Retry to allocate a new version.`,
          });
        }
        throw err;
      }
    }

    return notFound('Route not found');
  } catch (err) {
    console.error('catalog-write handler failed', err);
    return serverError(err instanceof Error ? err.message : undefined);
  }
};
