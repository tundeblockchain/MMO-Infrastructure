/**
 * Loot catalog validation - MMO-83
 *
 * Structural checks for item / drop-table / monster catalogs, plus
 * cross-catalog id checks. Callers pass the latest published referenced
 * catalog's ids — catalogs are versioned independently, so publish-time
 * validation uses the latest published item catalog (for drop-table
 * itemId) and the latest published drop-table catalog (for monster
 * dropTableId).
 *
 * Item wireId mappings are sticky across versions: a later item catalog
 * must keep every previously published id/wireId pair. New items may only
 * use unused wireIds. Retiring items is not allowed.
 */

import { ITEM_RARITIES, WEAPON_TYPES } from './models/item';

/** Maximum ZoneServer i32 wireId (0 is reserved for "no item"). */
export const MAX_ITEM_WIRE_ID = 2147483647;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value);
}

function collectIds(data: unknown): Set<string> {
  const ids = new Set<string>();
  if (!Array.isArray(data)) {
    return ids;
  }
  for (const row of data) {
    if (isRecord(row) && typeof row.id === 'string' && row.id.length > 0) {
      ids.add(row.id);
    }
  }
  return ids;
}

export function collectItemIds(data: unknown): Set<string> {
  return collectIds(data);
}

export function collectDropTableIds(data: unknown): Set<string> {
  return collectIds(data);
}

export function validateItemCatalog(data: unknown): string | null {
  if (!Array.isArray(data)) {
    return 'item data must be an array';
  }
  if (data.length === 0) {
    return 'item data must not be an empty array';
  }

  const seen = new Set<string>();
  const seenWireIds = new Set<number>();
  for (let i = 0; i < data.length; i++) {
    const row = data[i];
    const prefix = `item[${i}]`;
    if (!isRecord(row)) {
      return `${prefix} must be an object`;
    }
    if (!isNonEmptyString(row.id)) {
      return `${prefix}.id must be a non-empty string`;
    }
    if (seen.has(row.id)) {
      return `${prefix}.id "${row.id}" is duplicated`;
    }
    seen.add(row.id);
    if (!isInteger(row.wireId) || row.wireId < 1 || row.wireId > MAX_ITEM_WIRE_ID) {
      return `${prefix}.wireId must be an integer >= 1 and <= ${MAX_ITEM_WIRE_ID}`;
    }
    if (seenWireIds.has(row.wireId)) {
      return `${prefix}.wireId ${row.wireId} is duplicated`;
    }
    seenWireIds.add(row.wireId);
    if (!isNonEmptyString(row.name)) {
      return `${prefix}.name must be a non-empty string`;
    }
    if (!isNonEmptyString(row.iconRef)) {
      return `${prefix}.iconRef must be a non-empty string`;
    }
    if (!isInteger(row.stackSize) || row.stackSize < 1) {
      return `${prefix}.stackSize must be an integer >= 1`;
    }
    if (
      typeof row.rarity !== 'string' ||
      !(ITEM_RARITIES as readonly string[]).includes(row.rarity)
    ) {
      return `${prefix}.rarity must be one of: ${ITEM_RARITIES.join(', ')}`;
    }
    if (row.weaponType !== undefined) {
      if (
        typeof row.weaponType !== 'string' ||
        !(WEAPON_TYPES as readonly string[]).includes(row.weaponType)
      ) {
        return `${prefix}.weaponType must be one of: ${WEAPON_TYPES.join(', ')}`;
      }
    }
  }
  return null;
}

function collectItemWireMappings(data: unknown): {
  byId: Map<string, number>;
  byWireId: Map<number, string>;
} {
  const byId = new Map<string, number>();
  const byWireId = new Map<number, string>();
  if (!Array.isArray(data)) {
    return { byId, byWireId };
  }
  for (const row of data) {
    if (!isRecord(row) || !isNonEmptyString(row.id) || !isInteger(row.wireId)) {
      continue;
    }
    byId.set(row.id, row.wireId);
    byWireId.set(row.wireId, row.id);
  }
  return { byId, byWireId };
}

/**
 * Enforce sticky id ↔ wireId pairs against the latest published item catalog.
 * Skip (return null) when `previous` has no mappings (nothing published yet).
 */
export function validateItemWireIdStability(
  previous: unknown,
  next: unknown
): string | null {
  const prev = collectItemWireMappings(previous);
  if (prev.byId.size === 0) {
    return null;
  }
  const nextMaps = collectItemWireMappings(next);

  for (const [wireId, prevId] of prev.byWireId) {
    const nextId = nextMaps.byWireId.get(wireId);
    if (nextId !== undefined && nextId !== prevId) {
      return `wireId ${wireId} was published for item "${prevId}" and cannot be reused for item "${nextId}"`;
    }
  }

  for (const [id, prevWireId] of prev.byId) {
    const nextWireId = nextMaps.byId.get(id);
    if (nextWireId !== undefined && nextWireId !== prevWireId) {
      return `item "${id}" was published with wireId ${prevWireId} and cannot change to wireId ${nextWireId}`;
    }
  }

  for (const [id, prevWireId] of prev.byId) {
    if (!nextMaps.byId.has(id)) {
      return `item "${id}" (wireId ${prevWireId}) is missing from the new catalog; retiring items is not allowed`;
    }
  }

  return null;
}

export function validateDropTableCatalog(
  data: unknown,
  itemIds: Set<string>
): string | null {
  if (!Array.isArray(data)) {
    return 'drop-table data must be an array';
  }
  if (data.length === 0) {
    return 'drop-table data must not be an empty array';
  }

  const seen = new Set<string>();
  for (let i = 0; i < data.length; i++) {
    const row = data[i];
    const prefix = `drop-table[${i}]`;
    if (!isRecord(row)) {
      return `${prefix} must be an object`;
    }
    if (!isNonEmptyString(row.id)) {
      return `${prefix}.id must be a non-empty string`;
    }
    if (seen.has(row.id)) {
      return `${prefix}.id "${row.id}" is duplicated`;
    }
    seen.add(row.id);
    if (!Array.isArray(row.entries)) {
      return `${prefix}.entries must be an array`;
    }
    for (let j = 0; j < row.entries.length; j++) {
      const entry = row.entries[j];
      const entryPrefix = `${prefix}.entries[${j}]`;
      if (!isRecord(entry)) {
        return `${entryPrefix} must be an object`;
      }
      if (!isNonEmptyString(entry.itemId)) {
        return `${entryPrefix}.itemId must be a non-empty string`;
      }
      if (!itemIds.has(entry.itemId)) {
        return `${entryPrefix}.itemId "${entry.itemId}" is not in the latest published item catalog`;
      }
      if (
        typeof entry.chance !== 'number' ||
        !Number.isFinite(entry.chance) ||
        entry.chance < 0 ||
        entry.chance > 1
      ) {
        return `${entryPrefix}.chance must be a number between 0 and 1 inclusive`;
      }
      if (!isInteger(entry.minQuantity) || entry.minQuantity < 1) {
        return `${entryPrefix}.minQuantity must be an integer >= 1`;
      }
      if (!isInteger(entry.maxQuantity) || entry.maxQuantity < 1) {
        return `${entryPrefix}.maxQuantity must be an integer >= 1`;
      }
      if (entry.maxQuantity < entry.minQuantity) {
        return `${entryPrefix}.maxQuantity must be >= minQuantity`;
      }
    }
  }
  return null;
}

/**
 * Combat-constants catalog validation - MMO-105
 *
 * Structural check plus `timing.globalCooldown` when present. Omitted
 * `timing` / `timing.globalCooldown` is allowed so existing published
 * payloads still validate. When present, the value must be a finite
 * number >= 0. Does not rewrite the payload.
 */
export function validateCombatConstantsCatalog(data: unknown): string | null {
  if (!isRecord(data)) {
    return 'combat-constants data must be an object';
  }
  if (data.timing === undefined) {
    return null;
  }
  if (!isRecord(data.timing)) {
    return 'timing must be an object';
  }
  if (data.timing.globalCooldown === undefined) {
    return null;
  }
  if (
    typeof data.timing.globalCooldown !== 'number' ||
    !Number.isFinite(data.timing.globalCooldown) ||
    data.timing.globalCooldown < 0
  ) {
    return 'timing.globalCooldown must be a number >= 0';
  }
  return null;
}

export function validateMonsterCatalog(
  data: unknown,
  dropTableIds: Set<string>
): string | null {
  if (!Array.isArray(data)) {
    return 'monster data must be an array';
  }
  if (data.length === 0) {
    return 'monster data must not be an empty array';
  }

  const seen = new Set<string>();
  for (let i = 0; i < data.length; i++) {
    const row = data[i];
    const prefix = `monster[${i}]`;
    if (!isRecord(row)) {
      return `${prefix} must be an object`;
    }
    if (!isNonEmptyString(row.id)) {
      return `${prefix}.id must be a non-empty string`;
    }
    if (seen.has(row.id)) {
      return `${prefix}.id "${row.id}" is duplicated`;
    }
    seen.add(row.id);
    if (!isNonEmptyString(row.name)) {
      return `${prefix}.name must be a non-empty string`;
    }
    if (!isNonEmptyString(row.dropTableId)) {
      return `${prefix}.dropTableId must be a non-empty string`;
    }
    if (!dropTableIds.has(row.dropTableId)) {
      return `${prefix}.dropTableId "${row.dropTableId}" is not in the latest published drop-table catalog`;
    }
    if (!isInteger(row.xpReward) || row.xpReward < 0) {
      return `${prefix}.xpReward must be an integer >= 0`;
    }
    if (!isInteger(row.moneyReward) || row.moneyReward < 0) {
      return `${prefix}.moneyReward must be an integer >= 0`;
    }
  }
  return null;
}
