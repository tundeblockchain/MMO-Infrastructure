/**
 * Item Seed Data - MMO-83
 *
 * Small original item set for loot pickup. Names are original — not copied
 * from other games.
 */

import { ItemDefinition } from '../models';

export const ITEMS_V1: ItemDefinition[] = [
  {
    id: 'iron_shard',
    name: 'Iron Shard',
    iconRef: 'icons/items/iron_shard.png',
    stackSize: 99,
    rarity: 'common',
  },
  {
    id: 'copper_coil',
    name: 'Copper Coil',
    iconRef: 'icons/items/copper_coil.png',
    stackSize: 50,
    rarity: 'uncommon',
  },
  {
    id: 'aether_crystal',
    name: 'Aether Crystal',
    iconRef: 'icons/items/aether_crystal.png',
    stackSize: 20,
    rarity: 'rare',
  },
  {
    id: 'dusksteel_plate',
    name: 'Dusksteel Plate',
    iconRef: 'icons/items/dusksteel_plate.png',
    stackSize: 10,
    rarity: 'epic',
  },
  {
    id: 'starwoven_core',
    name: 'Starwoven Core',
    iconRef: 'icons/items/starwoven_core.png',
    stackSize: 1,
    rarity: 'legendary',
  },
];
