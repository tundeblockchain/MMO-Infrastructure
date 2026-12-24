/**
 * MMO-114: non-prod starter inventory (both Vanguard swords).
 * Prod omits the CDK env var and runtime refuses STAGE_NAME=prod.
 */

import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import {
  DEV_STARTER_ITEM_IDS,
  initialInventoryForNewCharacter,
  isDevStarterInventoryEnabled,
  mergeDevStarterInventory,
  starterInventoryEntries,
} from '../lambdas/shared/dev-starter-inventory';
import { DEFAULT_CHARACTER_STATS, MAX_INVENTORY_ENTRIES } from '../lambdas/shared/models';
import {
  cdkDevStarterInventoryValue,
  DEV_STARTER_INVENTORY_ENV,
} from '../lib/dev-starter-inventory';
import { MmoStage } from '../lib/mmo-stage';

const ENV = { account: '000000000000', region: 'eu-west-2' };

const BOTH_SWORDS = [
  { itemId: 'vanguard_arming_sword', quantity: 1 },
  { itemId: 'vanguard_greatsword', quantity: 1 },
];

function setFlag(options: { flag?: string; stage?: string }): void {
  if (options.flag === undefined) {
    delete process.env.DEV_STARTER_INVENTORY;
  } else {
    process.env.DEV_STARTER_INVENTORY = options.flag;
  }
  if (options.stage === undefined) {
    delete process.env.STAGE_NAME;
  } else {
    process.env.STAGE_NAME = options.stage;
  }
}

function lambdaEnv(
  template: Template,
  functionName: string
): Record<string, unknown> {
  const functions = template.findResources('AWS::Lambda::Function');
  const fn = Object.values(functions).find(
    (resource) =>
      (resource as { Properties?: { FunctionName?: string } }).Properties?.FunctionName ===
      functionName
  ) as { Properties?: { Environment?: { Variables?: Record<string, unknown> } } };
  expect(fn).toBeDefined();
  return fn.Properties?.Environment?.Variables ?? {};
}

describe('dev starter inventory helpers (MMO-114)', () => {
  afterEach(() => {
    delete process.env.DEV_STARTER_INVENTORY;
    delete process.env.STAGE_NAME;
  });

  it('matches catalog item ids for both Vanguard swords', () => {
    expect(DEV_STARTER_ITEM_IDS).toEqual([
      'vanguard_arming_sword',
      'vanguard_greatsword',
    ]);
    expect(starterInventoryEntries()).toEqual(BOTH_SWORDS);
  });

  it('keeps production DEFAULT_CHARACTER_STATS.inventory empty', () => {
    expect(DEFAULT_CHARACTER_STATS.inventory).toEqual([]);
  });

  describe('isDevStarterInventoryEnabled', () => {
    it('is on for a non-prod stage with the flag true', () => {
      setFlag({ flag: 'true', stage: 'dev' });
      expect(isDevStarterInventoryEnabled()).toBe(true);
    });

    it('is on when STAGE_NAME is unset and the flag is 1', () => {
      setFlag({ flag: '1' });
      expect(isDevStarterInventoryEnabled()).toBe(true);
    });

    it('is off when the flag is unset', () => {
      setFlag({ stage: 'dev' });
      expect(isDevStarterInventoryEnabled()).toBe(false);
    });

    it('is off in prod even if the flag is true', () => {
      setFlag({ flag: 'true', stage: 'prod' });
      expect(isDevStarterInventoryEnabled()).toBe(false);
    });
  });

  describe('initialInventoryForNewCharacter', () => {
    it('seeds both swords when the flag is on in non-prod', () => {
      setFlag({ flag: 'true', stage: 'dev' });
      expect(initialInventoryForNewCharacter()).toEqual(BOTH_SWORDS);
    });

    it('creates inventory: [] when the flag is off', () => {
      setFlag({ flag: 'false', stage: 'dev' });
      expect(initialInventoryForNewCharacter()).toEqual([]);
    });

    it('creates inventory: [] in prod', () => {
      setFlag({ flag: 'true', stage: 'prod' });
      expect(initialInventoryForNewCharacter()).toEqual([]);
    });
  });

  describe('mergeDevStarterInventory', () => {
    it('adds both missing swords and leaves other items unchanged', () => {
      const existing = [{ itemId: 'iron_shard', quantity: 4 }];
      const result = mergeDevStarterInventory(existing);
      expect(result.granted).toBe(2);
      expect(result.inventory).toEqual([
        { itemId: 'iron_shard', quantity: 4 },
        ...BOTH_SWORDS,
      ]);
    });

    it('adds only the missing sword', () => {
      const existing = [
        { itemId: 'vanguard_arming_sword', quantity: 1 },
        { itemId: 'copper_coil', quantity: 2 },
      ];
      const result = mergeDevStarterInventory(existing);
      expect(result.granted).toBe(1);
      expect(result.inventory).toEqual([
        { itemId: 'vanguard_arming_sword', quantity: 1 },
        { itemId: 'copper_coil', quantity: 2 },
        { itemId: 'vanguard_greatsword', quantity: 1 },
      ]);
    });

    it('is idempotent when both swords are already present', () => {
      const existing = [
        { itemId: 'iron_shard', quantity: 1 },
        ...BOTH_SWORDS,
      ];
      const first = mergeDevStarterInventory(existing);
      const second = mergeDevStarterInventory(first.inventory);
      expect(first.granted).toBe(0);
      expect(second.granted).toBe(0);
      expect(second.inventory).toEqual(existing);
    });

    it('does not change quantity of an existing starter sword', () => {
      const existing = [{ itemId: 'vanguard_greatsword', quantity: 3 }];
      const result = mergeDevStarterInventory(existing);
      expect(result.granted).toBe(1);
      expect(result.inventory).toEqual([
        { itemId: 'vanguard_greatsword', quantity: 3 },
        { itemId: 'vanguard_arming_sword', quantity: 1 },
      ]);
    });

    it('does not exceed MAX_INVENTORY_ENTRIES', () => {
      const existing = Array.from({ length: MAX_INVENTORY_ENTRIES }, (_, i) => ({
        itemId: `item_${i}`,
        quantity: 1,
      }));
      const result = mergeDevStarterInventory(existing);
      expect(result.granted).toBe(0);
      expect(result.inventory).toHaveLength(MAX_INVENTORY_ENTRIES);
    });
  });
});

describe('CDK DEV_STARTER_INVENTORY (MMO-114)', () => {
  it('sets the flag on character lambdas for dev and omits it for prod', () => {
    expect(cdkDevStarterInventoryValue('dev')).toBe('true');
    expect(cdkDevStarterInventoryValue('staging')).toBe('true');
    expect(cdkDevStarterInventoryValue('prod')).toBeUndefined();

    const app = new cdk.App();
    const dev = new MmoStage(app, 'Dev', { env: ENV, stageName: 'dev' });
    const prod = new MmoStage(app, 'Prod', { env: ENV, stageName: 'prod' });
    const devTemplate = Template.fromStack(dev.apiStack);
    const prodTemplate = Template.fromStack(prod.apiStack);

    for (const name of ['mmo-dev-characters', 'mmo-dev-characters-save']) {
      const env = lambdaEnv(devTemplate, name);
      expect(env[DEV_STARTER_INVENTORY_ENV]).toBe('true');
      expect(env.STAGE_NAME).toBe('dev');
    }

    for (const name of ['mmo-prod-characters', 'mmo-prod-characters-save']) {
      const env = lambdaEnv(prodTemplate, name);
      expect(env[DEV_STARTER_INVENTORY_ENV]).toBeUndefined();
      expect(env.STAGE_NAME).toBe('prod');
    }

    const prodJson = JSON.stringify(prodTemplate.toJSON());
    expect(prodJson).not.toContain(`"${DEV_STARTER_INVENTORY_ENV}":"true"`);
  });
});
