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
  /** Unique item identifier */
  id: string;
  /** Display name */
  name: string;
  /** Icon asset reference */
  iconRef: string;
  /** Maximum quantity per inventory stack (integer >= 1) */
  stackSize: number;
  /** Item rarity */
  rarity: ItemRarity;
}
