/**
 * Dev-only starter inventory (MMO-114).
 *
 * Grants both Vanguard swords so ZoneServer opcode 75 can equip them.
 * Enabled only when CDK sets DEV_STARTER_INVENTORY on a non-prod stage.
 * Production is refused even if the env var is accidentally set.
 *
 * Catalog ids (seed items.ts):
 *   vanguard_arming_sword  wireId 6
 *   vanguard_greatsword    wireId 7
 */

import { InventoryEntry, MAX_INVENTORY_ENTRIES } from './models';

export const DEV_STARTER_INVENTORY_ENV = 'DEV_STARTER_INVENTORY';

export const DEV_STARTER_ITEM_IDS = [
  'vanguard_arming_sword',
  'vanguard_greatsword',
] as const;

export type DevStarterItemId = (typeof DEV_STARTER_ITEM_IDS)[number];

/** True only for a non-prod stage with the CDK env flag on. */
export function isDevStarterInventoryEnabled(): boolean {
  if ((process.env.STAGE_NAME ?? '').trim().toLowerCase() === 'prod') {
    return false;
  }
  const flag = (process.env[DEV_STARTER_INVENTORY_ENV] ?? '').trim().toLowerCase();
  return flag === 'true' || flag === '1';
}

export function starterInventoryEntries(): InventoryEntry[] {
  return DEV_STARTER_ITEM_IDS.map((itemId) => ({ itemId, quantity: 1 }));
}

/** New-character inventory: both swords in non-prod, otherwise empty. */
export function initialInventoryForNewCharacter(): InventoryEntry[] {
  if (!isDevStarterInventoryEnabled()) {
    return [];
  }
  return starterInventoryEntries();
}

/**
 * Idempotently append any missing starter swords.
 * Never duplicates, never removes or changes other items.
 */
export function mergeDevStarterInventory(
  inventory: InventoryEntry[]
): { inventory: InventoryEntry[]; granted: number } {
  const merged = [...inventory];
  let granted = 0;
  for (const itemId of DEV_STARTER_ITEM_IDS) {
    if (merged.some((entry) => entry.itemId === itemId)) {
      continue;
    }
    if (merged.length >= MAX_INVENTORY_ENTRIES) {
      break;
    }
    merged.push({ itemId, quantity: 1 });
    granted += 1;
  }
  return { inventory: merged, granted };
}

/** Single log line. No character/account ids, tokens, or other PII. */
export function logDevStarterGrant(granted: number): void {
  if (granted > 0) {
    console.info(`granted ${granted} dev starter items`);
  }
}
