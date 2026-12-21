/**
 * Loot catalog validation - MMO-83
 *
 * Item, monster, and drop-table catalogs plus cross-catalog id checks.
 */

import {
  DROP_TABLES_V1,
  ITEMS_V1,
  MAX_ITEM_WIRE_ID,
  MONSTERS_V1,
  collectDropTableIds,
  collectItemIds,
  validateDropTableCatalog,
  validateItemCatalog,
  validateItemWireIdStability,
  validateMonsterCatalog,
} from '../lib/game-metadata';

const itemIds = collectItemIds(ITEMS_V1);
const dropTableIds = collectDropTableIds(DROP_TABLES_V1);

describe('Item catalog validation (MMO-83)', () => {
  it('accepts seed items', () => {
    expect(validateItemCatalog(ITEMS_V1)).toBeNull();
  });

  it('rejects a non-array', () => {
    expect(validateItemCatalog({ id: 'iron_shard' })).toBe('item data must be an array');
  });

  it('rejects an empty array', () => {
    expect(validateItemCatalog([])).toBe('item data must not be an empty array');
  });

  it('rejects stackSize below 1', () => {
    const data = [{ ...ITEMS_V1[0], stackSize: 0 }];
    expect(validateItemCatalog(data)).toContain('stackSize');
  });

  it('rejects unknown rarity', () => {
    const data = [{ ...ITEMS_V1[0], rarity: 'mythic' }];
    expect(validateItemCatalog(data)).toContain('rarity');
  });

  it('rejects a missing wireId', () => {
    const { wireId: _omitted, ...withoutWireId } = ITEMS_V1[0];
    expect(validateItemCatalog([withoutWireId])).toContain('wireId');
  });

  it('rejects a non-positive wireId', () => {
    expect(validateItemCatalog([{ ...ITEMS_V1[0], wireId: 0 }])).toContain('wireId');
    expect(validateItemCatalog([{ ...ITEMS_V1[0], wireId: -1 }])).toContain('wireId');
  });

  it('rejects a wireId above the i32 maximum', () => {
    const error = validateItemCatalog([{ ...ITEMS_V1[0], wireId: MAX_ITEM_WIRE_ID + 1 }]);
    expect(error).toContain('wireId');
    expect(error).toContain(String(MAX_ITEM_WIRE_ID));
  });

  it('accepts a wireId at the i32 maximum', () => {
    expect(
      validateItemCatalog([{ ...ITEMS_V1[0], wireId: MAX_ITEM_WIRE_ID }])
    ).toBeNull();
  });

  it('rejects a duplicate wireId', () => {
    const data = [
      { ...ITEMS_V1[0], id: 'iron_shard', wireId: 1 },
      { ...ITEMS_V1[1], id: 'copper_coil', wireId: 1 },
    ];
    const error = validateItemCatalog(data);
    expect(error).toContain('wireId');
    expect(error).toContain('duplicated');
  });

  it('seed wireIds are unique integers 1..N', () => {
    const wireIds = ITEMS_V1.map((item) => item.wireId);
    expect(wireIds).toEqual(ITEMS_V1.map((_, i) => i + 1));
    expect(new Set(wireIds).size).toBe(ITEMS_V1.length);
  });

  it('accepts seed items without weaponType (backward compatible)', () => {
    const { weaponType: _omitted, ...withoutWeaponType } = ITEMS_V1[0];
    expect(withoutWeaponType).not.toHaveProperty('weaponType');
    expect(validateItemCatalog([withoutWeaponType])).toBeNull();
    expect(ITEMS_V1[0].weaponType).toBeUndefined();
    expect(validateItemCatalog(ITEMS_V1)).toBeNull();
  });

  it('accepts valid weaponType none, 1h, and 2h', () => {
    expect(validateItemCatalog([{ ...ITEMS_V1[0], weaponType: 'none' }])).toBeNull();
    expect(validateItemCatalog([{ ...ITEMS_V1[0], weaponType: '1h' }])).toBeNull();
    expect(validateItemCatalog([{ ...ITEMS_V1[0], weaponType: '2h' }])).toBeNull();
  });

  it('rejects unknown weaponType', () => {
    const error = validateItemCatalog([{ ...ITEMS_V1[0], weaponType: 'dual' }]);
    expect(error).toContain('weaponType');
    expect(error).toContain('none');
    expect(error).toContain('1h');
    expect(error).toContain('2h');
  });
});

describe('Item wireId stability (MMO-83)', () => {
  const previous = [ITEMS_V1[0], ITEMS_V1[1]];

  it('skips when no previous mappings exist', () => {
    expect(validateItemWireIdStability([], previous)).toBeNull();
    expect(validateItemWireIdStability(null, previous)).toBeNull();
  });

  it('rejects a wireId remapped to a different item id', () => {
    const next = [{ ...ITEMS_V1[1], id: 'new_ore', wireId: 1 }];
    const error = validateItemWireIdStability([ITEMS_V1[0]], next);
    expect(error).toContain('wireId 1');
    expect(error).toContain('iron_shard');
    expect(error).toContain('new_ore');
  });

  it('rejects an existing item id with a different wireId', () => {
    const next = [{ ...ITEMS_V1[0], wireId: 7 }];
    const error = validateItemWireIdStability([ITEMS_V1[0]], next);
    expect(error).toContain('iron_shard');
    expect(error).toContain('wireId 1');
    expect(error).toContain('wireId 7');
  });

  it('rejects dropping a previously published id/wireId pair', () => {
    const next = [ITEMS_V1[1]];
    const error = validateItemWireIdStability(previous, next);
    expect(error).toContain('iron_shard');
    expect(error).toContain('wireId 1');
    expect(error).toContain('retiring items is not allowed');
  });

  it('accepts a superset that keeps old pairs and adds a fresh wireId', () => {
    expect(validateItemWireIdStability(previous, ITEMS_V1)).toBeNull();
  });
});

describe('Drop-table catalog validation (MMO-83)', () => {
  it('accepts seed drop tables against seed items', () => {
    expect(validateDropTableCatalog(DROP_TABLES_V1, itemIds)).toBeNull();
  });

  it('rejects a drop-table entry with an unknown item id', () => {
    const data = [
      {
        id: 'bad_table',
        entries: [
          { itemId: 'ghost_shard', chance: 0.5, minQuantity: 1, maxQuantity: 1 },
        ],
      },
    ];
    const error = validateDropTableCatalog(data, itemIds);
    expect(error).toContain('itemId');
    expect(error).toContain('ghost_shard');
    expect(error).toContain('latest published item catalog');
  });

  it('rejects chance outside 0..1', () => {
    const data = [
      {
        id: 'bad_chance',
        entries: [
          { itemId: 'iron_shard', chance: 1.5, minQuantity: 1, maxQuantity: 1 },
        ],
      },
    ];
    expect(validateDropTableCatalog(data, itemIds)).toContain('chance');
  });

  it('rejects maxQuantity below minQuantity', () => {
    const data = [
      {
        id: 'bad_qty',
        entries: [
          { itemId: 'iron_shard', chance: 0.5, minQuantity: 3, maxQuantity: 1 },
        ],
      },
    ];
    expect(validateDropTableCatalog(data, itemIds)).toContain('maxQuantity');
  });

  it('rejects minQuantity below 1', () => {
    const data = [
      {
        id: 'bad_min',
        entries: [
          { itemId: 'iron_shard', chance: 0.5, minQuantity: 0, maxQuantity: 1 },
        ],
      },
    ];
    expect(validateDropTableCatalog(data, itemIds)).toContain('minQuantity');
  });
});

describe('Monster catalog validation (MMO-83)', () => {
  it('accepts seed monsters against seed drop tables', () => {
    expect(validateMonsterCatalog(MONSTERS_V1, dropTableIds)).toBeNull();
  });

  it('rejects an unknown dropTableId', () => {
    const data = [
      {
        id: 'lost_spawn',
        name: 'Lost Spawn',
        dropTableId: 'missing_table',
        xpReward: 25,
        moneyReward: 5,
      },
    ];
    const error = validateMonsterCatalog(data, dropTableIds);
    expect(error).toContain('dropTableId');
    expect(error).toContain('missing_table');
    expect(error).toContain('latest published drop-table catalog');
  });

  it('rejects negative xpReward', () => {
    const data = [{ ...MONSTERS_V1[0], xpReward: -1 }];
    expect(validateMonsterCatalog(data, dropTableIds)).toContain('xpReward');
  });
});

describe('Seed loot catalogs (MMO-83)', () => {
  it('has a few original items covering all rarities', () => {
    expect(ITEMS_V1.length).toBeGreaterThanOrEqual(4);
    const rarities = new Set(ITEMS_V1.map((item) => item.rarity));
    expect(rarities.has('common')).toBe(true);
    expect(rarities.has('legendary')).toBe(true);
  });

  it('includes original Vanguard 1h and 2h weapons (MMO-100)', () => {
    const arming = ITEMS_V1.find((item) => item.id === 'vanguard_arming_sword');
    const greatsword = ITEMS_V1.find((item) => item.id === 'vanguard_greatsword');
    expect(arming).toMatchObject({
      wireId: 6,
      weaponType: '1h',
      stackSize: 1,
      rarity: 'common',
    });
    expect(greatsword).toMatchObject({
      wireId: 7,
      weaponType: '2h',
      stackSize: 1,
      rarity: 'uncommon',
    });
  });

  it('has a couple of monsters and drop tables', () => {
    expect(MONSTERS_V1.length).toBeGreaterThanOrEqual(2);
    expect(DROP_TABLES_V1.length).toBeGreaterThanOrEqual(2);
  });

  it('every drop-table entry itemId exists in ITEMS_V1', () => {
    for (const table of DROP_TABLES_V1) {
      for (const entry of table.entries) {
        expect(itemIds.has(entry.itemId)).toBe(true);
      }
    }
  });

  it('every monster dropTableId exists in DROP_TABLES_V1', () => {
    for (const monster of MONSTERS_V1) {
      expect(dropTableIds.has(monster.dropTableId)).toBe(true);
    }
  });
});
