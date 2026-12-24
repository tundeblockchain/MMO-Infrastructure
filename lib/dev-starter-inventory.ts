/**
 * CDK wiring for MMO-114. Production never receives the env var.
 * Any other stage name (currently `dev`) gets DEV_STARTER_INVENTORY=true.
 */

export const DEV_STARTER_INVENTORY_ENV = 'DEV_STARTER_INVENTORY';

/** `true` for non-prod stages; `undefined` so prod templates omit the variable. */
export function cdkDevStarterInventoryValue(stageName: string): string | undefined {
  if (stageName === 'prod') {
    return undefined;
  }
  return 'true';
}
