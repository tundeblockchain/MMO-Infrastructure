import { ConditionalCheckFailedException, DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import {
  initialInventoryForNewCharacter,
  isDevStarterInventoryEnabled,
  logDevStarterGrant,
  mergeDevStarterInventory,
} from './dev-starter-inventory';
import {
  CharacterRecord,
  CharacterSummary,
  DEFAULT_CHARACTER_STATS,
  InventoryEntry,
  normalizeInventory,
} from './models';
import { randomUUID } from 'crypto';

/** Thrown when a conditional character write fails the accountId == uid check. */
export class CharacterOwnershipError extends Error {
  readonly statusCode = 403 as const;

  constructor(message = 'Character is not owned by this account') {
    super(message);
    this.name = 'CharacterOwnershipError';
  }
}

const client = DynamoDBDocumentClient.from(new DynamoDBClient({}));

function getTableName(): string {
  const name = process.env.TABLE_NAME;
  if (!name) {
    throw new Error('TABLE_NAME is not configured');
  }
  return name;
}

export function accountPk(accountId: string): string {
  return `ACCOUNT#${accountId}`;
}

export function characterSk(characterId: string): string {
  return `CHAR#${characterId}`;
}

export async function ensureAccountProfile(accountId: string): Promise<void> {
  const now = new Date().toISOString();

  await client.send(
    new PutCommand({
      TableName: getTableName(),
      Item: {
        PK: accountPk(accountId),
        SK: 'PROFILE',
        accountId,
        createdAt: now,
        updatedAt: now,
      },
      ConditionExpression: 'attribute_not_exists(PK)',
    })
  ).catch((err: { name?: string }) => {
    if (err.name !== 'ConditionalCheckFailedException') {
      throw err;
    }
  });
}

export async function listCharacters(accountId: string): Promise<CharacterSummary[]> {
  const result = await client.send(
    new QueryCommand({
      TableName: getTableName(),
      KeyConditionExpression: 'PK = :pk AND begins_with(SK, :skPrefix)',
      ExpressionAttributeValues: {
        ':pk': accountPk(accountId),
        ':skPrefix': 'CHAR#',
      },
    })
  );

  return (result.Items ?? []).map((item) => ({
    characterId: item.characterId as string,
    name: item.name as string,
    level: item.level as number,
    zoneId: item.zoneId as string,
  }));
}

export async function createCharacter(accountId: string, name: string): Promise<CharacterRecord> {
  const characterId = randomUUID();
  const now = new Date().toISOString();

  const inventory = initialInventoryForNewCharacter();
  const record: CharacterRecord = {
    characterId,
    accountId,
    name,
    ...DEFAULT_CHARACTER_STATS,
    inventory,
    createdAt: now,
    updatedAt: now,
  };

  await client.send(
    new PutCommand({
      TableName: getTableName(),
      Item: {
        PK: accountPk(accountId),
        SK: characterSk(characterId),
        GSI1PK: `NAME#${name.toLowerCase()}`,
        GSI1SK: accountPk(accountId),
        ...record,
      },
      ConditionExpression: 'attribute_not_exists(SK)',
    })
  );

  logDevStarterGrant(inventory.length);
  return record;
}

function itemToCharacter(item: Record<string, unknown>): CharacterRecord {
  const record = item as unknown as CharacterRecord;
  return {
    ...record,
    inventory: normalizeInventory(record.inventory),
  };
}

/**
 * Strongly consistent load so a just-committed ZoneServer save is visible
 * before the non-prod starter-inventory backfill decides what to write.
 */
async function loadCharacter(
  accountId: string,
  characterId: string
): Promise<CharacterRecord | null> {
  const result = await client.send(
    new GetCommand({
      TableName: getTableName(),
      Key: {
        PK: accountPk(accountId),
        SK: characterSk(characterId),
      },
      ConsistentRead: true,
    })
  );

  if (!result.Item) {
    return null;
  }

  const record = itemToCharacter(result.Item as Record<string, unknown>);
  // Defense in depth: stored accountId must match the uid used as PK.
  if (record.accountId !== accountId) {
    return null;
  }
  return record;
}

export async function getCharacter(
  accountId: string,
  characterId: string
): Promise<CharacterRecord | null> {
  const loaded = await loadCharacter(accountId, characterId);
  if (!loaded) {
    return null;
  }
  return backfillDevStarterInventory(loaded);
}

function isConditionalCheckFailed(err: unknown): boolean {
  return (
    err instanceof ConditionalCheckFailedException ||
    (!!err &&
      typeof err === 'object' &&
      'name' in err &&
      (err as { name?: string }).name === 'ConditionalCheckFailedException')
  );
}

/**
 * SET only inventory + updatedAt, and only if updatedAt still matches the
 * snapshot we read. A concurrent ZoneServer save changes updatedAt and wins.
 */
async function tryWriteStarterInventory(
  character: CharacterRecord,
  inventory: InventoryEntry[]
): Promise<CharacterRecord | 'conflict'> {
  const now = new Date().toISOString();
  const expectedUpdatedAt = character.updatedAt;
  const hasUpdatedAt =
    typeof expectedUpdatedAt === 'string' && expectedUpdatedAt.length > 0;

  try {
    const result = await client.send(
      new UpdateCommand({
        TableName: getTableName(),
        Key: {
          PK: accountPk(character.accountId),
          SK: characterSk(character.characterId),
        },
        UpdateExpression: 'SET #inventory = :inventory, #updatedAt = :updatedAt',
        ConditionExpression: hasUpdatedAt
          ? 'attribute_exists(PK) AND attribute_exists(SK) AND accountId = :uid AND #updatedAt = :expectedUpdatedAt'
          : 'attribute_exists(PK) AND attribute_exists(SK) AND accountId = :uid AND attribute_not_exists(#updatedAt)',
        ExpressionAttributeNames: {
          '#inventory': 'inventory',
          '#updatedAt': 'updatedAt',
        },
        ExpressionAttributeValues: {
          ':inventory': inventory,
          ':updatedAt': now,
          ':uid': character.accountId,
          ...(hasUpdatedAt ? { ':expectedUpdatedAt': expectedUpdatedAt } : {}),
        },
        ReturnValues: 'ALL_NEW',
      })
    );

    const attrs = result.Attributes as Record<string, unknown> | undefined;
    if (attrs) {
      return itemToCharacter(attrs);
    }
    return { ...character, inventory, updatedAt: now };
  } catch (err) {
    if (isConditionalCheckFailed(err)) {
      return 'conflict';
    }
    throw err;
  }
}

/**
 * ZoneServer handshake loads the character via GET. In non-prod, persist any
 * missing starter swords so existing characters can equip without a DB edit.
 *
 * The write is a conditional UpdateItem (inventory + updatedAt only). If a
 * save lands in between, we re-read once and retry the merge against the
 * fresh inventory. A second conflict skips the grant and returns the latest
 * record — never a 500, never a full-record overwrite.
 */
async function backfillDevStarterInventory(
  character: CharacterRecord
): Promise<CharacterRecord> {
  if (!isDevStarterInventoryEnabled()) {
    return character;
  }

  const first = mergeDevStarterInventory(character.inventory);
  if (first.granted === 0) {
    return character;
  }

  const firstWrite = await tryWriteStarterInventory(character, first.inventory);
  if (firstWrite !== 'conflict') {
    logDevStarterGrant(first.granted);
    return firstWrite;
  }

  const retrySource = await loadCharacter(character.accountId, character.characterId);
  if (!retrySource) {
    return character;
  }

  const second = mergeDevStarterInventory(retrySource.inventory);
  if (second.granted === 0) {
    return retrySource;
  }

  const secondWrite = await tryWriteStarterInventory(retrySource, second.inventory);
  if (secondWrite !== 'conflict') {
    logDevStarterGrant(second.granted);
    return secondWrite;
  }

  const freshest = await loadCharacter(character.accountId, character.characterId);
  return freshest ?? retrySource;
}

/**
 * Replace a character snapshot. `expectedAccountId` is the caller uid
 * (JWT subject, or ZoneServer ticket uid from GET query / PUT body).
 * The Put is atomic: the item must already exist and its stored accountId
 * must equal that uid. PK/SK are always written from the uid + path
 * characterId so the body cannot move the item to another account.
 */
export async function saveCharacter(
  record: CharacterRecord,
  expectedAccountId: string
): Promise<CharacterRecord> {
  if (!expectedAccountId || record.accountId !== expectedAccountId) {
    throw new CharacterOwnershipError();
  }

  const updated: CharacterRecord = {
    ...record,
    accountId: expectedAccountId,
    updatedAt: new Date().toISOString(),
  };

  try {
    await client.send(
      new PutCommand({
        TableName: getTableName(),
        Item: {
          ...updated,
          PK: accountPk(expectedAccountId),
          SK: characterSk(updated.characterId),
          GSI1PK: `NAME#${updated.name.toLowerCase()}`,
          GSI1SK: accountPk(expectedAccountId),
          accountId: expectedAccountId,
          characterId: updated.characterId,
        },
        ConditionExpression:
          'attribute_exists(PK) AND attribute_exists(SK) AND accountId = :uid',
        ExpressionAttributeValues: {
          ':uid': expectedAccountId,
        },
      })
    );
  } catch (err: unknown) {
    if (isConditionalCheckFailed(err)) {
      throw new CharacterOwnershipError();
    }
    throw err;
  }

  return updated;
}
