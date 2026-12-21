/**
 * Item Seed Data - MMO-83 / MMO-100
 *
 * Small original item set for loot pickup. Names are original — not copied
 * from other games. MMO-100 adds original Vanguard 1h/2h weapons; existing
 * items omit weaponType (defaults to 'none').
 */

import { ItemDefinition } from '../models';

export const ITEMS_V1: ItemDefinition[] = [
  {
    id: 'iron_shard',
    wireId: 1,
    name: 'Iron Shard',
    iconRef: 'icons/items/iron_shard.png',
    stackSize: 99,
    rarity: 'common',
  },
  {
    id: 'copper_coil',
    wireId: 2,
    name: 'Copper Coil',
    iconRef: 'icons/items/copper_coil.png',
    stackSize: 50,
    rarity: 'uncommon',
  },
  {
    id: 'aether_crystal',
    wireId: 3,
    name: 'Aether Crystal',
    iconRef: 'icons/items/aether_crystal.png',
    stackSize: 20,
    rarity: 'rare',
  },
  {
    id: 'dusksteel_plate',
    wireId: 4,
    name: 'Dusksteel Plate',
    iconRef: 'icons/items/dusksteel_plate.png',
    stackSize: 10,
    rarity: 'epic',
  },
  {
    id: 'starwoven_core',
    wireId: 5,
    name: 'Starwoven Core',
    iconRef: 'icons/items/starwoven_core.png',
    stackSize: 1,
    rarity: 'legendary',
  },
  {
    id: 'vanguard_arming_sword',
    wireId: 6,
    name: 'Vanguard Arming Sword',
    iconRef: 'icons/items/vanguard_arming_sword.png',
    stackSize: 1,
    rarity: 'common',
    weaponType: '1h',
  },
  {
    id: 'vanguard_greatsword',
    wireId: 7,
    name: 'Vanguard Greatsword',
    iconRef: 'icons/items/vanguard_greatsword.png',
    stackSize: 1,
    rarity: 'uncommon',
    weaponType: '2h',
  },
];
