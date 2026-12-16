/**
 * Drop Table Catalog - MMO-83
 *
 * Per-monster loot rolls. Each entry references an item catalog id.
 * Cross-catalog references are validated against the latest published
 * item catalog at publish time (see validation.ts).
 */

export interface DropTableEntry {
  /** Item catalog id */
  itemId: string;
  /** Drop chance in [0, 1] (1.0 = always) */
  chance: number;
  /** Minimum quantity on a successful roll (integer >= 1) */
  minQuantity: number;
  /** Maximum quantity on a successful roll (integer >= minQuantity) */
  maxQuantity: number;
}

export interface DropTableDefinition {
  /** Unique drop-table identifier */
  id: string;
  /** Weighted item rolls for this table */
  entries: DropTableEntry[];
}
