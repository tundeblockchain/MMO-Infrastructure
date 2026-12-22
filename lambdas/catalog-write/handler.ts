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
 *   The sticky check reads the latest published item version with ConsistentRead
 *   on the base table (LATEST pointer, falling back to a VERSION# query) and
 *   publishes the new version plus LATEST in one conditional transaction (MMO-87).
 * - Empty `data` arrays are rejected with 400
 * - A published item row with missing or unparsable data returns 500, not 400
 * - LATEST may only point at a published version (MMO-92). A failed pointer
 *   condition returns 409 that names the LATEST pointer check, not a generic
 *   overwrite. Version allocation uses a consistent base-table read.
 */

import { APIGatewayProxyHandlerV2 } from 'aws-lambda';
import {
  DynamoDBClient,
  ConditionalCheckFailedException,
  TransactionCanceledException,
} from '@aws-sdk/client-dynamodb';
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  TransactWriteCommand,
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
  validateCombatConstantsCatalog,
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

/**
 * Base-table pointer to the latest published item catalog version.
 * Same PK as item versions (`CATALOG#item`) so a ConsistentRead Get is enough;
 * SK is not `VERSION#…`, so version queries are unchanged.
 */
const ITEM_LATEST_SK = 'LATEST';

/**
 * Optimistic lock for item publishes. The LATEST pointer is written in the
 * same transaction as the new version row:
 * - pointer missing (first publish, or seed/legacy rows): `attribute_not_exists(PK)`
 * - pointer present: `version = :expected` (the version we validated against)
 * Either condition failing cancels the transaction, so a concurrent publish
 * cannot skip the sticky wireId check.
 *
 * A TransactWrite cancellation maps to 409 only when a CancellationReasons
 * entry is ConditionalCheckFailed or TransactionConflict. Any other
 * cancellation reason surfaces as 5xx (MMO-89).
 */
type ItemPublishLock =
  | { pointerExists: false; previousVersion: number | null }
  | { pointerExists: true; previousVersion: number };

const VERSION_CONFLICT_CANCELLATION_CODES = new Set([
  'ConditionalCheckFailed',
  'TransactionConflict',
]);

function isConflictCancellationCode(code: string | undefined): boolean {
  return !!code && VERSION_CONFLICT_CANCELLATION_CODES.has(code);
}

function isVersionConflictCancellation(err: unknown): boolean {
  if (err instanceof ConditionalCheckFailedException) {
    return true;
  }
  if (!(err instanceof TransactionCanceledException)) {
    return false;
  }
  return (err.CancellationReasons ?? []).some((reason) =>
    isConflictCancellationCode(reason?.Code)
  );
}

/**
 * TransactItems[1] is the LATEST pointer Put. A condition/conflict failure
 * there is a pointer race, not a version-row overwrite (MMO-92).
 */
const LATEST_POINTER_TRANSACT_INDEX = 1;

function isLatestPointerConflictCancellation(err: unknown): boolean {
  if (!(err instanceof TransactionCanceledException)) {
    return false;
  }
  return isConflictCancellationCode(
    err.CancellationReasons?.[LATEST_POINTER_TRANSACT_INDEX]?.Code
  );
}

class PublishedCatalogUnreadableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PublishedCatalogUnreadableError';
  }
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
 * ConsistentRead on the base table so a just-committed version is visible
 * (MMO-92). Concurrent puts still use attribute_not_exists, so a remaining
 * race returns 409 rather than overwriting.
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
      ConsistentRead: true,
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
 *
 * Item catalogs also update the LATEST pointer in the same transaction so
 * the next sticky wireId check cannot miss a just-published version.
 */
async function publishNewCatalogVersion(
  catalogType: CatalogType,
  data: unknown,
  createdBy: string,
  releaseNotes?: string,
  itemLock?: ItemPublishLock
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
    if (catalogType === 'item') {
      await putItemCatalogVersion(catalogItem, version, now, itemLock);
    } else {
      await client.send(
        new PutCommand({
          TableName: tableName,
          Item: catalogItem,
          ConditionExpression: 'attribute_not_exists(PK) AND attribute_not_exists(SK)',
        })
      );
    }
  } catch (err) {
    if (isLatestPointerConflictCancellation(err)) {
      throw new LatestPointerConflictError();
    }
    if (isVersionConflictCancellation(err)) {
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

async function putItemCatalogVersion(
  catalogItem: Record<string, unknown>,
  version: number,
  now: string,
  itemLock?: ItemPublishLock
): Promise<void> {
  const lock = itemLock ?? { pointerExists: false, previousVersion: null };
  const latestPut = lock.pointerExists
    ? {
        TableName: tableName,
        Item: {
          PK: catalogPk('item'),
          SK: ITEM_LATEST_SK,
          catalogType: 'item',
          version,
          updatedAt: now,
        },
        ConditionExpression: 'version = :expected',
        ExpressionAttributeValues: { ':expected': lock.previousVersion },
      }
    : {
        TableName: tableName,
        Item: {
          PK: catalogPk('item'),
          SK: ITEM_LATEST_SK,
          catalogType: 'item',
          version,
          updatedAt: now,
        },
        ConditionExpression: 'attribute_not_exists(PK)',
      };

  await client.send(
    new TransactWriteCommand({
      TransactItems: [
        {
          Put: {
            TableName: tableName,
            Item: catalogItem,
            ConditionExpression: 'attribute_not_exists(PK) AND attribute_not_exists(SK)',
          },
        },
        { Put: latestPut },
      ],
    })
  );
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

class LatestPointerConflictError extends Error {
  constructor() {
    super('LATEST pointer check failed. Retry to read the current published version.');
    this.name = 'LatestPointerConflictError';
  }
}

/**
 * Latest published catalog `data` for a type, or null if none exists.
 * Used to resolve cross-catalog ids (drop-table → item, monster → drop-table).
 * Item wireId checks do not use this — they read the base table (see
 * loadLatestPublishedItemCatalog).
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

function requireReadableItemCatalogData(item: Record<string, unknown>): unknown {
  if (!Object.prototype.hasOwnProperty.call(item, 'data') || item.data === null || item.data === undefined) {
    throw new PublishedCatalogUnreadableError('Published item catalog is missing data');
  }
  const structural = validateItemCatalog(item.data);
  if (structural) {
    throw new PublishedCatalogUnreadableError('Published item catalog data is unreadable');
  }
  return item.data;
}

/**
 * Latest published item catalog for the sticky wireId check.
 *
 * Reads the LATEST pointer with ConsistentRead on the base table, then the
 * version row (also ConsistentRead). The pointed-to row must be published
 * (MMO-92). GSI2 is not used — that index is eventually consistent and two
 * publishes close together could skip the check.
 *
 * Seed / rows written before this pointer existed have no LATEST item; in that
 * case we ConsistentRead Query VERSION# on the same partition and treat the
 * next publish's pointer write as `attribute_not_exists`. The fallback query
 * follows LastEvaluatedKey until the result is complete (MMO-89).
 */
async function loadLatestPublishedItemCatalog(): Promise<{
  data: unknown | null;
  lock: ItemPublishLock;
}> {
  const pointer = await client.send(
    new GetCommand({
      TableName: tableName,
      Key: {
        PK: catalogPk('item'),
        SK: ITEM_LATEST_SK,
      },
      ConsistentRead: true,
    })
  );

  if (pointer?.Item) {
    const version = pointer.Item.version as unknown;
    if (typeof version !== 'number' || !Number.isInteger(version) || version < 1) {
      throw new PublishedCatalogUnreadableError('Published item catalog data is unreadable');
    }
    const row = await client.send(
      new GetCommand({
        TableName: tableName,
        Key: {
          PK: catalogPk('item'),
          SK: versionSk(version),
        },
        ConsistentRead: true,
      })
    );
    if (!row?.Item) {
      throw new PublishedCatalogUnreadableError('Published item catalog is missing data');
    }
    if (row.Item.status !== 'published') {
      throw new PublishedCatalogUnreadableError(
        'LATEST pointer does not point at a published version'
      );
    }
    const data = requireReadableItemCatalogData(row.Item as Record<string, unknown>);
    return { data, lock: { pointerExists: true, previousVersion: version } };
  }

  const items = await queryAllItemVersionsConsistent();
  const published = items.find((item) => item.status === 'published');
  if (!published) {
    return { data: null, lock: { pointerExists: false, previousVersion: null } };
  }
  const version = published.version as unknown;
  if (typeof version !== 'number' || !Number.isInteger(version) || version < 1) {
    throw new PublishedCatalogUnreadableError('Published item catalog data is unreadable');
  }
  const data = requireReadableItemCatalogData(published);
  return { data, lock: { pointerExists: false, previousVersion: version } };
}

/**
 * Consistent base-table VERSION# query for the item partition.
 * Pages until LastEvaluatedKey is absent so a truncated first page cannot
 * hide a published version from the sticky wireId check.
 */
async function queryAllItemVersionsConsistent(): Promise<Record<string, unknown>[]> {
  const items: Record<string, unknown>[] = [];
  let exclusiveStartKey: Record<string, unknown> | undefined;

  do {
    const result = await client.send(
      new QueryCommand({
        TableName: tableName,
        KeyConditionExpression: 'PK = :pk AND begins_with(SK, :skPrefix)',
        ExpressionAttributeValues: {
          ':pk': catalogPk('item'),
          ':skPrefix': 'VERSION#',
        },
        ScanIndexForward: false,
        ConsistentRead: true,
        ...(exclusiveStartKey ? { ExclusiveStartKey: exclusiveStartKey } : {}),
      })
    );
    items.push(...((result.Items ?? []) as Record<string, unknown>[]));
    exclusiveStartKey = result.LastEvaluatedKey as Record<string, unknown> | undefined;
  } while (exclusiveStartKey);

  return items;
}

type CatalogValidation =
  | { ok: false; message: string }
  | { ok: true; itemLock?: ItemPublishLock };

/**
 * Validate catalog data has basic structure (and loot cross-catalog refs).
 * Returns an error message if invalid.
 */
async function validateCatalogData(
  catalogType: CatalogType,
  data: unknown
): Promise<CatalogValidation> {
  if (data === null || data === undefined) {
    return { ok: false, message: 'Catalog data is required' };
  }

  switch (catalogType) {
    case 'combat-constants': {
      const combatError = validateCombatConstantsCatalog(data);
      if (combatError) {
        return { ok: false, message: combatError };
      }
      break;
    }

    case 'class':
    case 'skill':
    case 'status':
    case 'element':
    case 'resonance':
      if (!Array.isArray(data)) {
        return { ok: false, message: `${catalogType} data must be an array` };
      }
      if (data.length === 0) {
        return { ok: false, message: `${catalogType} data must not be an empty array` };
      }
      if (catalogType === 'skill') {
        const skillError = validateSkillEffects(data);
        if (skillError) {
          return { ok: false, message: skillError };
        }
        const variantError = validateSkillWeaponVariants(data);
        if (variantError) {
          return { ok: false, message: variantError };
        }
      }
      break;

    case 'item': {
      const structural = validateItemCatalog(data);
      if (structural) {
        return { ok: false, message: structural };
      }
      const previous = await loadLatestPublishedItemCatalog();
      if (previous.data !== null) {
        const stability = validateItemWireIdStability(previous.data, data);
        if (stability) {
          return { ok: false, message: stability };
        }
      }
      return { ok: true, itemLock: previous.lock };
    }

    case 'drop-table': {
      if (!Array.isArray(data)) {
        return { ok: false, message: 'drop-table data must be an array' };
      }
      if (data.length === 0) {
        return { ok: false, message: 'drop-table data must not be an empty array' };
      }
      const itemData = await getLatestPublishedCatalogData('item');
      if (itemData === null) {
        return {
          ok: false,
          message:
            'Cannot validate drop-table itemId references because no published item catalog exists',
        };
      }
      const dropError = validateDropTableCatalog(data, collectItemIds(itemData));
      if (dropError) {
        return { ok: false, message: dropError };
      }
      break;
    }

    case 'monster': {
      if (!Array.isArray(data)) {
        return { ok: false, message: 'monster data must be an array' };
      }
      if (data.length === 0) {
        return { ok: false, message: 'monster data must not be an empty array' };
      }
      const dropTableData = await getLatestPublishedCatalogData('drop-table');
      if (dropTableData === null) {
        return {
          ok: false,
          message:
            'Cannot validate monster dropTableId references because no published drop-table catalog exists',
        };
      }
      const monsterError = validateMonsterCatalog(data, collectDropTableIds(dropTableData));
      if (monsterError) {
        return { ok: false, message: monsterError };
      }
      break;
    }
  }

  return { ok: true };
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

const WEAPON_VARIANT_KEYS = ['1h', '2h'] as const;
const DISPLACEMENT_KINDS = ['dash', 'leap'] as const;
const MAX_DISPLACEMENT_DISTANCE = 30;
const MAX_DISPLACEMENT_DURATION_MS = 5000;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value);
}

/**
 * Validate optional skill `weaponVariants` (MMO-100).
 * Absent is allowed. Present values must be an object whose only keys are
 * '1h' / '2h', with each listed field checked when present. Does not rewrite
 * the payload — omitted variant fields fall back to the base skill at use time.
 */
function validateSkillWeaponVariants(data: unknown[]): string | null {
  for (let i = 0; i < data.length; i++) {
    const skill = data[i];
    if (!isPlainObject(skill)) {
      continue;
    }
    if (skill.weaponVariants === undefined) {
      continue;
    }
    const prefix = `skill[${i}].weaponVariants`;
    const variants = skill.weaponVariants;
    if (!isPlainObject(variants)) {
      return `${prefix} must be an object`;
    }
    for (const key of Object.keys(variants)) {
      if (!(WEAPON_VARIANT_KEYS as readonly string[]).includes(key)) {
        return `${prefix} has unknown key "${key}"; allowed keys: ${WEAPON_VARIANT_KEYS.join(', ')}`;
      }
      const variantError = validateSkillWeaponVariant(
        variants[key],
        `${prefix}.${key}`
      );
      if (variantError) {
        return variantError;
      }
    }
  }
  return null;
}

function validateSkillWeaponVariant(value: unknown, prefix: string): string | null {
  if (!isPlainObject(value)) {
    return `${prefix} must be an object`;
  }
  if (value.damageMultiplier !== undefined) {
    if (!isFiniteNumber(value.damageMultiplier) || value.damageMultiplier < 0) {
      return `${prefix}.damageMultiplier must be a number >= 0`;
    }
  }
  if (value.timing !== undefined) {
    const timingError = validateSkillWeaponVariantTiming(value.timing, `${prefix}.timing`);
    if (timingError) {
      return timingError;
    }
  }
  if (value.range !== undefined) {
    if (!isFiniteNumber(value.range) || value.range < 0) {
      return `${prefix}.range must be a number >= 0`;
    }
  }
  if (value.animationKey !== undefined) {
    if (!isNonEmptyString(value.animationKey)) {
      return `${prefix}.animationKey must be a non-empty string`;
    }
  }
  if (value.displacement !== undefined) {
    const displacementError = validateSkillWeaponDisplacement(
      value.displacement,
      `${prefix}.displacement`
    );
    if (displacementError) {
      return displacementError;
    }
  }
  return null;
}

function validateSkillWeaponVariantTiming(value: unknown, prefix: string): string | null {
  if (!isPlainObject(value)) {
    return `${prefix} must be an object`;
  }
  for (const field of ['castMs', 'activeMs', 'recoveryMs'] as const) {
    if (value[field] === undefined) {
      continue;
    }
    if (!isInteger(value[field]) || value[field] < 0) {
      return `${prefix}.${field} must be an integer >= 0`;
    }
  }
  return null;
}

function validateSkillWeaponDisplacement(value: unknown, prefix: string): string | null {
  if (!isPlainObject(value)) {
    return `${prefix} must be an object`;
  }
  if (
    typeof value.kind !== 'string' ||
    !(DISPLACEMENT_KINDS as readonly string[]).includes(value.kind)
  ) {
    return `${prefix}.kind must be one of: ${DISPLACEMENT_KINDS.join(', ')}`;
  }
  if (
    !isFiniteNumber(value.maxDistance) ||
    value.maxDistance <= 0 ||
    value.maxDistance > MAX_DISPLACEMENT_DISTANCE
  ) {
    return `${prefix}.maxDistance must be a number > 0 and <= ${MAX_DISPLACEMENT_DISTANCE}`;
  }
  if (
    !isInteger(value.durationMs) ||
    value.durationMs <= 0 ||
    value.durationMs > MAX_DISPLACEMENT_DURATION_MS
  ) {
    return `${prefix}.durationMs must be an integer > 0 and <= ${MAX_DISPLACEMENT_DURATION_MS}`;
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

      const validation = await validateCatalogData(catalogType, body.data);
      if (!validation.ok) {
        return badRequest(validation.message);
      }

      try {
        const result = await publishNewCatalogVersion(
          catalogType,
          body.data,
          auth.accountId,
          body.releaseNotes,
          validation.itemLock
        );
        return json(201, result);
      } catch (err) {
        if (err instanceof LatestPointerConflictError) {
          return json(409, { error: err.message });
        }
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
