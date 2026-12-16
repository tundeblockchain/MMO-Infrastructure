export interface InventoryEntry {
  itemId: string;
  quantity: number;
}

/** Maximum unique inventory stacks persisted on a character snapshot. */
export const MAX_INVENTORY_ENTRIES = 256;

export interface CharacterRecord {
  characterId: string;
  accountId: string;
  name: string;
  level: number;
  xp: number;
  money: number;
  hp: number;
  maxHp: number;
  sp: number;
  maxSp: number;
  zoneId: string;
  x: number;
  y: number;
  z: number;
  inventory: InventoryEntry[];
  createdAt: string;
  updatedAt: string;
}

export interface CharacterSummary {
  characterId: string;
  name: string;
  level: number;
  zoneId: string;
}

export interface EnterWorldResponse {
  gameSessionToken: string;
  character: CharacterRecord;
  zoneHost: string;
  zonePort: number;
}

export const DEFAULT_CHARACTER_STATS = {
  level: 1,
  xp: 0,
  money: 0,
  hp: 100,
  maxHp: 100,
  sp: 50,
  maxSp: 50,
  zoneId: 'zone-1',
  x: 0,
  y: 0,
  z: 0,
  inventory: [] as InventoryEntry[],
} as const;

/**
 * Records stored before MMO-83 have no inventory field.
 * Missing / null / non-array values load as an empty array.
 */
export function normalizeInventory(value: unknown): InventoryEntry[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value as InventoryEntry[];
}

/**
 * Validate an inventory payload for character save.
 * Returns an error message, or null if valid.
 */
export function validateInventory(value: unknown): string | null {
  if (!Array.isArray(value)) {
    return 'inventory must be an array';
  }
  if (value.length > MAX_INVENTORY_ENTRIES) {
    return `inventory must have at most ${MAX_INVENTORY_ENTRIES} entries`;
  }
  for (let i = 0; i < value.length; i++) {
    const entry = value[i];
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      return `inventory[${i}] must be an object`;
    }
    const itemId = (entry as { itemId?: unknown }).itemId;
    const quantity = (entry as { quantity?: unknown }).quantity;
    if (typeof itemId !== 'string' || itemId.trim().length === 0) {
      return `inventory[${i}].itemId must be a non-empty string`;
    }
    if (typeof quantity !== 'number' || !Number.isInteger(quantity) || quantity < 1) {
      return `inventory[${i}].quantity must be a positive integer`;
    }
  }
  return null;
}
