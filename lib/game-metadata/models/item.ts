/**
 * Item Catalog - MMO-83 / MMO-100
 *
 * Stackable item definitions used by inventory and drop tables.
 * MMO-100 adds optional weaponType ('none' | '1h' | '2h').
 */

export const ITEM_RARITIES = [
  'common',
  'uncommon',
  'rare',
  'epic',
  'legendary',
] as const;

export type ItemRarity = (typeof ITEM_RARITIES)[number];

/** Equipped weapon stance. Omitted values default to 'none' (MMO-100). */
export const WEAPON_TYPES = ['none', '1h', '2h'] as const;

export type WeaponType = (typeof WEAPON_TYPES)[number];

export interface ItemDefinition {
  /** Unique catalog key used by drop-table entries and inventory */
  id: string;
  /**
   * ZoneServer wire protocol i32 (LootSpawn / LootPickup / inventory opcodes).
   * Required integer 1..2147483647, unique in this catalog. 0 is reserved for "no item".
   * Once published, an id ↔ wireId pair is sticky: later versions must keep every
   * previously published pair. New items may only use unused wireIds. Retiring
   * items is not allowed.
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
  /**
   * Equipped weapon stance (MMO-100). Optional; omitted values default to `'none'`.
   * Published catalogs are stored as posted — GET does not rewrite older versions.
   */
  weaponType?: WeaponType;
}
