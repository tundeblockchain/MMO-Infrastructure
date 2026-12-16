/**
 * Monster Catalog - MMO-83
 *
 * Monster definitions with a drop-table reference and per-monster rewards.
 * Combat-constants additionalConstants (defaultMonsterXp / defaultMonsterMoney)
 * remain the global fallbacks for uncatalogued monsters; they are not removed.
 * When xpReward / moneyReward are set here, ZoneServer should use those values.
 */

export interface MonsterDefinition {
  /** Unique monster identifier */
  id: string;
  /** Display name */
  name: string;
  /** Drop-table catalog id */
  dropTableId: string;
  /** XP granted on kill (integer >= 0). Overrides defaultMonsterXp when set. */
  xpReward: number;
  /** Money granted on kill (integer >= 0). Overrides defaultMonsterMoney when set. */
  moneyReward: number;
}
