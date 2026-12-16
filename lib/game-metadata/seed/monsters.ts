/**
 * Monster Seed Data - MMO-83
 *
 * Original monsters. xpReward / moneyReward mirror combat-constants
 * defaultMonsterXp (25) and defaultMonsterMoney (5) unless a monster
 * should pay more. Those combat constants stay as global fallbacks.
 */

import { MonsterDefinition } from '../models';

export const MONSTERS_V1: MonsterDefinition[] = [
  {
    id: 'rustback_beetle',
    name: 'Rustback Beetle',
    dropTableId: 'rustback_drops',
    xpReward: 25,
    moneyReward: 5,
  },
  {
    id: 'hollow_wisp',
    name: 'Hollow Wisp',
    dropTableId: 'hollow_wisp_drops',
    xpReward: 40,
    moneyReward: 8,
  },
];
