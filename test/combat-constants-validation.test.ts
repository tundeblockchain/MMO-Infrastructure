/**
 * Combat constants catalog validation - MMO-105
 *
 * Nested timing.globalCooldown: omitted timing / omitted field is allowed.
 * When present, the value must be a finite number >= 0.
 */

import {
  COMBAT_CONSTANTS_V1,
  COMBAT_CONSTANTS_V2,
  validateCombatConstantsCatalog,
} from '../lib/game-metadata';

function withGcd(globalCooldown: unknown) {
  return {
    ...COMBAT_CONSTANTS_V1,
    timing: { ...COMBAT_CONSTANTS_V1.timing, globalCooldown },
  };
}

function withoutGcd() {
  const { globalCooldown: _omitted, ...timing } = COMBAT_CONSTANTS_V1.timing;
  return { ...COMBAT_CONSTANTS_V1, timing };
}

describe('Combat constants timing.globalCooldown (MMO-105)', () => {
  it('accepts seed combat-constants v1 and v2', () => {
    expect(COMBAT_CONSTANTS_V1.timing.globalCooldown).toBe(0.75);
    expect(COMBAT_CONSTANTS_V2.timing.globalCooldown).toBe(0.75);
    expect(validateCombatConstantsCatalog(COMBAT_CONSTANTS_V1)).toBeNull();
    expect(validateCombatConstantsCatalog(COMBAT_CONSTANTS_V2)).toBeNull();
  });

  it('accepts constants without the field', () => {
    const omittedTiming = { ...COMBAT_CONSTANTS_V1 } as Record<string, unknown>;
    delete omittedTiming.timing;
    expect(omittedTiming).not.toHaveProperty('timing');
    expect(validateCombatConstantsCatalog(omittedTiming)).toBeNull();

    const omittedField = withoutGcd();
    expect(omittedField.timing).not.toHaveProperty('globalCooldown');
    expect(validateCombatConstantsCatalog(omittedField)).toBeNull();
  });

  it('accepts 0 and 0.75', () => {
    expect(validateCombatConstantsCatalog(withGcd(0))).toBeNull();
    expect(validateCombatConstantsCatalog(withGcd(0.75))).toBeNull();
  });

  it('rejects negative', () => {
    expect(validateCombatConstantsCatalog(withGcd(-0.1))).toBe(
      'timing.globalCooldown must be a number >= 0'
    );
  });

  it('rejects non-number', () => {
    expect(validateCombatConstantsCatalog(withGcd('0.75'))).toBe(
      'timing.globalCooldown must be a number >= 0'
    );
    expect(validateCombatConstantsCatalog(withGcd(null))).toBe(
      'timing.globalCooldown must be a number >= 0'
    );
    expect(validateCombatConstantsCatalog(withGcd(true))).toBe(
      'timing.globalCooldown must be a number >= 0'
    );
  });

  it('rejects NaN/Infinity', () => {
    expect(validateCombatConstantsCatalog(withGcd(Number.NaN))).toBe(
      'timing.globalCooldown must be a number >= 0'
    );
    expect(validateCombatConstantsCatalog(withGcd(Number.POSITIVE_INFINITY))).toBe(
      'timing.globalCooldown must be a number >= 0'
    );
    expect(validateCombatConstantsCatalog(withGcd(Number.NEGATIVE_INFINITY))).toBe(
      'timing.globalCooldown must be a number >= 0'
    );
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
