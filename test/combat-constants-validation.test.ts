/**
 * Combat constants catalog validation - MMO-105
 *
 * Optional top-level globalCooldown: omitted is allowed (server default 0.5s).
 * When present, the value must be a finite number >= 0.
 */

import {
  COMBAT_CONSTANTS_V1,
  COMBAT_CONSTANTS_V2,
  DEFAULT_GLOBAL_COOLDOWN_SECONDS,
  validateCombatConstantsCatalog,
} from '../lib/game-metadata';

describe('Combat constants globalCooldown (MMO-105)', () => {
  it('accepts seed combat-constants v1 and v2', () => {
    expect(validateCombatConstantsCatalog(COMBAT_CONSTANTS_V1)).toBeNull();
    expect(validateCombatConstantsCatalog(COMBAT_CONSTANTS_V2)).toBeNull();
  });

  it('accepts constants without the field', () => {
    const { globalCooldown: _omitted, ...without } = COMBAT_CONSTANTS_V1;
    expect(without).not.toHaveProperty('globalCooldown');
    expect(validateCombatConstantsCatalog(without)).toBeNull();
  });

  it('accepts 0 and 0.5', () => {
    expect(
      validateCombatConstantsCatalog({ ...COMBAT_CONSTANTS_V1, globalCooldown: 0 })
    ).toBeNull();
    expect(
      validateCombatConstantsCatalog({
        ...COMBAT_CONSTANTS_V1,
        globalCooldown: 0.5,
      })
    ).toBeNull();
    expect(DEFAULT_GLOBAL_COOLDOWN_SECONDS).toBe(0.5);
  });

  it('rejects negative', () => {
    expect(
      validateCombatConstantsCatalog({ ...COMBAT_CONSTANTS_V1, globalCooldown: -0.1 })
    ).toBe('globalCooldown must be a number >= 0');
  });

  it('rejects non-number', () => {
    expect(
      validateCombatConstantsCatalog({
        ...COMBAT_CONSTANTS_V1,
        globalCooldown: '0.5',
      })
    ).toBe('globalCooldown must be a number >= 0');
    expect(
      validateCombatConstantsCatalog({
        ...COMBAT_CONSTANTS_V1,
        globalCooldown: null,
      })
    ).toBe('globalCooldown must be a number >= 0');
    expect(
      validateCombatConstantsCatalog({
        ...COMBAT_CONSTANTS_V1,
        globalCooldown: true,
      })
    ).toBe('globalCooldown must be a number >= 0');
  });

  it('rejects NaN/Infinity', () => {
    expect(
      validateCombatConstantsCatalog({
        ...COMBAT_CONSTANTS_V1,
        globalCooldown: Number.NaN,
      })
    ).toBe('globalCooldown must be a number >= 0');
    expect(
      validateCombatConstantsCatalog({
        ...COMBAT_CONSTANTS_V1,
        globalCooldown: Number.POSITIVE_INFINITY,
      })
    ).toBe('globalCooldown must be a number >= 0');
    expect(
      validateCombatConstantsCatalog({
        ...COMBAT_CONSTANTS_V1,
        globalCooldown: Number.NEGATIVE_INFINITY,
      })
    ).toBe('globalCooldown must be a number >= 0');
  });

  it('rejects a non-object payload', () => {
    expect(validateCombatConstantsCatalog([{ powerScaling: {} }])).toBe(
      'combat-constants data must be an object'
    );
    expect(validateCombatConstantsCatalog(null)).toBe(
      'combat-constants data must be an object'
    );
  });
});
