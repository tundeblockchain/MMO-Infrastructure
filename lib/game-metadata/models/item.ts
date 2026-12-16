/**
 * Item Catalog - MMO-83
 *
 * Stackable item definitions used by inventory and drop tables.
 */

export const ITEM_RARITIES = [
  'common',
  'uncommon',
  'rare',
  'epic',
  'legendary',
] as const;

export type ItemRarity = (typeof ITEM_RARITIES)[number];

export interface ItemDefinition {
  /** Unique catalog key used by drop-table entries and inventory */
  id: string;
  /**
   * ZoneServer wire protocol i32 (LootSpawn / LootPickup / inventory opcodes).
   * Required integer >= 1, unique in this catalog. 0 is reserved for "no item".
   * Once published, a wireId must never be reused for a different item.
   */
  wireId: number;
  /** Display name */
  name: string;
  /** Icon asset reference */
  iconRef: string;
  /** Maximum quantity per inventory stack (integer >= 1) */
  stackSize: number;
  /** Item rarity */
  rarity: ItemRarity;
}
