/**
 * Game Metadata Models - MMO-4
 *
 * Barrel export for all model types.
 * Published versions are IMMUTABLE - new changes require a new version number.
 */

// Common types
export {
  CatalogStatus,
  ResourceId,
  SkillKind,
  SkillEffect,
  ElementId,
  ResonanceId,
  StatusCategory,
  ClassId,
} from './common';

// Combat constants
export {
  PowerScalingConstants,
  SpeedConstants,
  VitalityConstants,
  AccuracyConstants,
  CriticalConstants,
  DefenseConstants,
  GlancingHitConstants,
  StatusConstants,
  StatAllocationBand,
  StatCapConstants,
  DodgeConstants,
  CombatTimingConstants,
  StaggerConstants,
  PvPConstants,
  CombatConstants,
  DEFAULT_GLOBAL_COOLDOWN_SECONDS,
} from './combat-constants';

// Class catalog
export {
  PrimaryStats,
  ClassStartingStats,
  ClassDefinition,
} from './class';

// Skill catalog
export {
  ScalingVector,
  PerStackCoefficients,
  ConditionalCoefficient,
  StaggerCoefficients,
  PvPMultipliers,
  ActivePhaseType,
  SkillTiming,
  ResourceEffect,
  SkillCoefficients,
  WEAPON_VARIANT_KEYS,
  WeaponVariantKey,
  SKILL_DISPLACEMENT_KINDS,
  SkillDisplacementKind,
  SkillWeaponVariantTiming,
  SkillWeaponDisplacement,
  SkillWeaponVariant,
  SkillWeaponVariants,
  SkillDefinition,
} from './skill';

// Status, element, resonance
export {
  StatusDefinition,
  ElementDefinition,
  ResonanceDefinition,
} from './status-element-resonance';

// Item, monster, drop-table (MMO-83)
export {
  ITEM_RARITIES,
  ItemRarity,
  WEAPON_TYPES,
  WeaponType,
  ItemDefinition,
} from './item';

export {
  MonsterDefinition,
} from './monster';

export {
  DropTableEntry,
  DropTableDefinition,
} from './drop-table';

// Catalog version containers
export {
  CatalogVersion,
  CombatConstantsCatalog,
  ClassCatalog,
  SkillCatalog,
  StatusCatalog,
  ElementCatalog,
  ResonanceCatalog,
  ItemCatalog,
  MonsterCatalog,
  DropTableCatalog,
  GameCatalog,
  CatalogType,
} from './catalog';
