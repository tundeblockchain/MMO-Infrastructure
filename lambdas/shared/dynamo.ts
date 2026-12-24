import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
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

export async function getCharacter(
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
    })
  );

  if (!result.Item) {
    return null;
  }

  const record = result.Item as CharacterRecord;
  // Defense in depth: stored accountId must match the uid used as PK.
  if (record.accountId !== accountId) {
    return null;
  }

  const loaded: CharacterRecord = {
    ...record,
    inventory: normalizeInventory(record.inventory),
  };

  return backfillDevStarterInventory(loaded);
}

/**
 * ZoneServer handshake loads the character via GET. In non-prod, persist any
 * missing starter swords so existing characters can equip without a DB edit.
 */
async function backfillDevStarterInventory(
  character: CharacterRecord
): Promise<CharacterRecord> {
  if (!isDevStarterInventoryEnabled()) {
    return character;
  }

  const { inventory, granted } = mergeDevStarterInventory(character.inventory);
  if (granted === 0) {
    return character;
  }

  const updated = await saveCharacter(
    { ...character, inventory },
    character.accountId
  );
  logDevStarterGrant(granted);
  return updated;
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
    if (
      err &&
      typeof err === 'object' &&
      'name' in err &&
      (err as { name?: string }).name === 'ConditionalCheckFailedException'
    ) {
      throw new CharacterOwnershipError();
    }
    throw err;
  }

  return updated;
}
