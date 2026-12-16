/**
 * Drop Table Seed Data - MMO-83
 *
 * Original drop tables referencing ITEMS_V1 ids.
 */

import { DropTableDefinition } from '../models';

export const DROP_TABLES_V1: DropTableDefinition[] = [
  {
    id: 'rustback_drops',
    entries: [
      { itemId: 'iron_shard', chance: 0.8, minQuantity: 1, maxQuantity: 3 },
      { itemId: 'copper_coil', chance: 0.15, minQuantity: 1, maxQuantity: 1 },
    ],
  },
  {
    id: 'hollow_wisp_drops',
    entries: [
      { itemId: 'aether_crystal', chance: 0.25, minQuantity: 1, maxQuantity: 1 },
      { itemId: 'iron_shard', chance: 0.4, minQuantity: 1, maxQuantity: 2 },
      { itemId: 'starwoven_core', chance: 0.01, minQuantity: 1, maxQuantity: 1 },
    ],
  },
];
