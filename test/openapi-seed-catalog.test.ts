/**
 * OpenAPI seed catalog validation - MMO-31
 *
 * Every seed catalog document must validate against the OpenAPI entity schemas.
 * Undeclared seed keys fail so spec/seed drift is caught in CI.
 */

import * as fs from 'fs';
import * as path from 'path';
import Ajv, { ErrorObject, ValidateFunction } from 'ajv';
import addFormats from 'ajv-formats';
import * as yaml from 'js-yaml';
import {
  CLASSES_V1,
  COMBAT_CONSTANTS_V1,
  COMBAT_CONSTANTS_V2,
  DROP_TABLES_V1,
  ELEMENTS_V1,
  ITEMS_V1,
  MONSTERS_V1,
  RESONANCES_V1,
  SKILLS_V1,
  STATUSES_V1,
} from '../lib/game-metadata';

type JsonSchema = Record<string, unknown>;

interface OpenApiSpec {
  components: {
    schemas: Record<string, JsonSchema>;
  };
}

const SPEC_PATH = path.join(__dirname, '../contracts/openapi.yaml');
const RESOURCE_IDS = [
  'resolve',
  'focus',
  'mana',
  'charge',
  'radiance',
  'judgement',
  'momentum',
] as const;

function loadSpec(): OpenApiSpec {
  return yaml.load(fs.readFileSync(SPEC_PATH, 'utf8')) as OpenApiSpec;
}

interface NumericExample {
  pointer: string;
  type: string;
  example: unknown;
}

function collectNumericExamples(node: unknown, pointer: string, out: NumericExample[]): void {
  if (node === null || typeof node !== 'object') {
    return;
  }
  if (Array.isArray(node)) {
    node.forEach((item, index) => collectNumericExamples(item, `${pointer}/${index}`, out));
    return;
  }

  const obj = node as Record<string, unknown>;
  if ((obj.type === 'number' || obj.type === 'integer') && 'example' in obj) {
    out.push({ pointer, type: obj.type as string, example: obj.example });
  }
  for (const [key, value] of Object.entries(obj)) {
    collectNumericExamples(value, `${pointer}/${key}`, out);
  }
}

function convertOpenApiSchema(schema: unknown): unknown {
  if (Array.isArray(schema)) {
    return schema.map(convertOpenApiSchema);
  }
  if (!schema || typeof schema !== 'object') {
    return schema;
  }

  const obj = { ...(schema as JsonSchema) };
  const nullable = obj.nullable === true;
  delete obj.nullable;

  for (const [key, value] of Object.entries(obj)) {
    if (key !== '$ref') {
      obj[key] = convertOpenApiSchema(value);
    }
  }

  if (!nullable) {
    return obj;
  }
  if (typeof obj.type === 'string') {
    obj.type = [obj.type, 'null'];
    return obj;
  }
  if (Array.isArray(obj.type) && !obj.type.includes('null')) {
    obj.type = [...obj.type, 'null'];
    return obj;
  }
  return { anyOf: [obj, { type: 'null' }] };
}

function createAjv(spec: OpenApiSpec): Ajv {
  const ajv = new Ajv({
    allErrors: true,
    strict: false,
    validateFormats: true,
  });
  addFormats(ajv);

  for (const [name, schema] of Object.entries(spec.components.schemas)) {
    ajv.addSchema(convertOpenApiSchema(schema) as object, `#/components/schemas/${name}`);
  }
  return ajv;
}

function formatErrors(errors: ErrorObject[] | null | undefined): string {
  if (!errors?.length) {
    return 'unknown validation error';
  }
  return errors
    .map((err) => `${err.instancePath || '/'} ${err.message}${err.params ? ` ${JSON.stringify(err.params)}` : ''}`)
    .join('\n');
}

function resolveRef(schema: JsonSchema, schemas: Record<string, JsonSchema>): JsonSchema {
  const ref = schema.$ref;
  if (typeof ref !== 'string') {
    return schema;
  }
  const prefix = '#/components/schemas/';
  if (!ref.startsWith(prefix)) {
    throw new Error(`Unsupported $ref: ${ref}`);
  }
  const name = ref.slice(prefix.length);
  const target = schemas[name];
  if (!target) {
    throw new Error(`Missing schema ${name}`);
  }
  return resolveRef(target, schemas);
}

function mergedProperties(
  schema: JsonSchema,
  schemas: Record<string, JsonSchema>
): Record<string, JsonSchema> {
  const resolved = resolveRef(schema, schemas);
  const props: Record<string, JsonSchema> = {};

  const allOf = resolved.allOf;
  if (Array.isArray(allOf)) {
    for (const part of allOf) {
      Object.assign(props, mergedProperties(part as JsonSchema, schemas));
    }
  }

  const own = resolved.properties;
  if (own && typeof own === 'object') {
    Object.assign(props, own as Record<string, JsonSchema>);
  }
  return props;
}

function additionalPropertiesSchema(
  schema: JsonSchema,
  schemas: Record<string, JsonSchema>
): JsonSchema | boolean | undefined {
  const resolved = resolveRef(schema, schemas);
  if (resolved.additionalProperties !== undefined) {
    return resolved.additionalProperties as JsonSchema | boolean;
  }
  const allOf = resolved.allOf;
  if (Array.isArray(allOf)) {
    for (const part of allOf) {
      const extra = additionalPropertiesSchema(part as JsonSchema, schemas);
      if (extra !== undefined) {
        return extra;
      }
    }
  }
  return undefined;
}

function itemsSchema(
  schema: JsonSchema,
  schemas: Record<string, JsonSchema>
): JsonSchema | undefined {
  const resolved = resolveRef(schema, schemas);
  if (resolved.items && typeof resolved.items === 'object') {
    return resolved.items as JsonSchema;
  }
  return undefined;
}

/**
 * Fail if seed JSON has a key the OpenAPI schema does not declare.
 * Maps that set additionalProperties to a schema (effectOverrides, targetVariants,
 * additionalConstants, strongAgainst, etc.) may use dynamic keys.
 */
function assertDeclaredKeys(
  data: unknown,
  schema: JsonSchema,
  schemas: Record<string, JsonSchema>,
  pointer: string
): void {
  if (data === null || typeof data !== 'object') {
    return;
  }

  if (Array.isArray(data)) {
    const items = itemsSchema(schema, schemas);
    if (!items) {
      return;
    }
    data.forEach((item, index) => {
      assertDeclaredKeys(item, items, schemas, `${pointer}/${index}`);
    });
    return;
  }

  const props = mergedProperties(schema, schemas);
  const extra = additionalPropertiesSchema(schema, schemas);

  for (const [key, value] of Object.entries(data as Record<string, unknown>)) {
    const child = props[key];
    if (child) {
      assertDeclaredKeys(value, child, schemas, `${pointer}/${key}`);
      continue;
    }
    if (extra && typeof extra === 'object') {
      assertDeclaredKeys(value, extra, schemas, `${pointer}/${key}`);
      continue;
    }
    throw new Error(`Seed key ${pointer}/${key} is not declared in the OpenAPI schema`);
  }
}

function expectValid(validate: ValidateFunction, document: unknown, label: string): void {
  const ok = validate(document);
  if (!ok) {
    throw new Error(`${label} failed OpenAPI validation:\n${formatErrors(validate.errors)}`);
  }
}

describe('OpenAPI spec vs seed catalogs (MMO-31)', () => {
  const spec = loadSpec();
  const schemas = spec.components.schemas;
  const ajv = createAjv(spec);

  const validateClass = ajv.getSchema('#/components/schemas/ClassDefinition');
  const validateSkill = ajv.getSchema('#/components/schemas/SkillDefinition');
  const validateStatus = ajv.getSchema('#/components/schemas/StatusDefinition');
  const validateElement = ajv.getSchema('#/components/schemas/ElementDefinition');
  const validateResonance = ajv.getSchema('#/components/schemas/ResonanceDefinition');
  const validateCombat = ajv.getSchema('#/components/schemas/CombatConstantsData');
  const validateItem = ajv.getSchema('#/components/schemas/ItemDefinition');
  const validateMonster = ajv.getSchema('#/components/schemas/MonsterDefinition');
  const validateDropTable = ajv.getSchema('#/components/schemas/DropTableDefinition');
  const validateInventoryEntry = ajv.getSchema('#/components/schemas/InventoryEntry');

  it('loads the entity schemas used by catalog publish', () => {
    expect(validateClass).toBeDefined();
    expect(validateSkill).toBeDefined();
    expect(validateStatus).toBeDefined();
    expect(validateElement).toBeDefined();
    expect(validateResonance).toBeDefined();
    expect(validateCombat).toBeDefined();
    expect(validateItem).toBeDefined();
    expect(validateMonster).toBeDefined();
    expect(validateDropTable).toBeDefined();
    expect(validateInventoryEntry).toBeDefined();
  });

  it('parses number/integer schema examples as YAML numbers, not strings', () => {
    const examples: NumericExample[] = [];
    collectNumericExamples(spec, '', examples);
    expect(examples.length).toBeGreaterThan(0);

    for (const item of examples) {
      expect(typeof item.example).toBe('number');
    }

    const combat = schemas.CombatConstantsData as JsonSchema;
    const defense = ((combat.properties as JsonSchema).defense as JsonSchema).properties as JsonSchema;
    const timing = ((combat.properties as JsonSchema).timing as JsonSchema).properties as JsonSchema;
    expect(typeof (defense.blockDamageReduction as JsonSchema).example).toBe('number');
    expect((defense.blockDamageReduction as JsonSchema).example).toBe(0.60);
    expect(typeof (timing.globalCooldown as JsonSchema).example).toBe('number');
    expect((timing.globalCooldown as JsonSchema).example).toBe(0.75);
  });

  describe('every seed document validates', () => {
    it.each(CLASSES_V1.map((doc) => [doc.classId, doc] as const))(
      'class %s',
      (_id, doc) => {
        expectValid(validateClass!, doc, `class ${doc.classId}`);
        assertDeclaredKeys(doc, schemas.ClassDefinition, schemas, `/class/${doc.classId}`);
      }
    );

    it.each(SKILLS_V1.map((doc) => [doc.skillId, doc] as const))(
      'skill %s',
      (_id, doc) => {
        expectValid(validateSkill!, doc, `skill ${doc.skillId}`);
        assertDeclaredKeys(doc, schemas.SkillDefinition, schemas, `/skill/${doc.skillId}`);
      }
    );

    it.each(STATUSES_V1.map((doc) => [doc.statusId, doc] as const))(
      'status %s',
      (_id, doc) => {
        expectValid(validateStatus!, doc, `status ${doc.statusId}`);
        assertDeclaredKeys(doc, schemas.StatusDefinition, schemas, `/status/${doc.statusId}`);
      }
    );

    it.each(ELEMENTS_V1.map((doc) => [doc.elementId, doc] as const))(
      'element %s',
      (_id, doc) => {
        expectValid(validateElement!, doc, `element ${doc.elementId}`);
        assertDeclaredKeys(doc, schemas.ElementDefinition, schemas, `/element/${doc.elementId}`);
      }
    );

    it.each(RESONANCES_V1.map((doc) => [doc.resonanceId, doc] as const))(
      'resonance %s',
      (_id, doc) => {
        expectValid(validateResonance!, doc, `resonance ${doc.resonanceId}`);
        assertDeclaredKeys(doc, schemas.ResonanceDefinition, schemas, `/resonance/${doc.resonanceId}`);
      }
    );

    it('combat-constants v1', () => {
      expectValid(validateCombat!, COMBAT_CONSTANTS_V1, 'combat-constants v1');
      assertDeclaredKeys(COMBAT_CONSTANTS_V1, schemas.CombatConstantsData, schemas, '/combat-constants/v1');
    });

    it('combat-constants v2', () => {
      expectValid(validateCombat!, COMBAT_CONSTANTS_V2, 'combat-constants v2');
      assertDeclaredKeys(COMBAT_CONSTANTS_V2, schemas.CombatConstantsData, schemas, '/combat-constants/v2');
    });

    it.each(ITEMS_V1.map((doc) => [doc.id, doc] as const))(
      'item %s',
      (_id, doc) => {
        expectValid(validateItem!, doc, `item ${doc.id}`);
        assertDeclaredKeys(doc, schemas.ItemDefinition, schemas, `/item/${doc.id}`);
      }
    );

    it.each(MONSTERS_V1.map((doc) => [doc.id, doc] as const))(
      'monster %s',
      (_id, doc) => {
        expectValid(validateMonster!, doc, `monster ${doc.id}`);
        assertDeclaredKeys(doc, schemas.MonsterDefinition, schemas, `/monster/${doc.id}`);
      }
    );

    it.each(DROP_TABLES_V1.map((doc) => [doc.id, doc] as const))(
      'drop-table %s',
      (_id, doc) => {
        expectValid(validateDropTable!, doc, `drop-table ${doc.id}`);
        assertDeclaredKeys(doc, schemas.DropTableDefinition, schemas, `/drop-table/${doc.id}`);
      }
    );
  });

  describe('MMO-31 schema gaps are declared', () => {
    const perStack = schemas.PerStackCoefficients.properties as JsonSchema;
    const conditional = schemas.ConditionalCoefficient.properties as JsonSchema;
    const skillCoefficients = schemas.SkillCoefficients.properties as JsonSchema;
    const stagger = schemas.StaggerCoefficients.properties as JsonSchema;
    const pvp = schemas.PvPMultipliers.properties as JsonSchema;
    const classProps = schemas.ClassDefinition.properties as JsonSchema;

    it('declares perStack.scalingPerStack', () => {
      expect(perStack.scalingPerStack).toBeDefined();
    });

    it('declares conditionals[].scaling', () => {
      expect(conditional.scaling).toBeDefined();
    });

    it('declares coefficients.targetVariants', () => {
      expect(skillCoefficients.targetVariants).toBeDefined();
    });

    it('declares stagger.targetVariants', () => {
      expect(stagger.targetVariants).toBeDefined();
    });

    it('declares extra PvP keys used by seed', () => {
      expect(pvp.statusOverrides).toBeDefined();
      expect(pvp.missingHealthCap).toBeDefined();
      expect(pvp.exhaustedDurationSeconds).toBeDefined();
    });

    it('secondaryResource uses ResourceId, not judgement-only', () => {
      expect(classProps.secondaryResource).toEqual({
        $ref: '#/components/schemas/ResourceId',
        description: expect.any(String),
      });
      expect(schemas.ResourceId.enum).toEqual([...RESOURCE_IDS]);
    });
  });

  describe('SkillDefinition effect (MMO-73)', () => {
    const skillProps = schemas.SkillDefinition.properties as JsonSchema;
    const effect = skillProps.effect as JsonSchema;
    const required = schemas.SkillDefinition.required as string[];

    it('declares optional effect enum damage | heal with default damage', () => {
      expect(effect).toBeDefined();
      expect(effect.type).toBe('string');
      expect(effect.enum).toEqual(['damage', 'heal']);
      expect(effect.default).toBe('damage');
      expect(required).not.toContain('effect');
    });

    it('accepts omitted effect, damage, and heal', () => {
      const base = { ...SKILLS_V1[0] };
      const { effect: _omitted, ...withoutEffect } = base as typeof base & { effect?: string };
      expectValid(validateSkill!, withoutEffect, 'omitted effect');
      expectValid(validateSkill!, { ...base, effect: 'damage' }, 'effect damage');
      expectValid(validateSkill!, { ...base, effect: 'heal' }, 'effect heal');
    });

    it('rejects values other than damage or heal', () => {
      expect(validateSkill!({ ...SKILLS_V1[0], effect: 'buff' })).toBe(false);
      expect(validateSkill!({ ...SKILLS_V1[0], effect: 'Heal' })).toBe(false);
    });
  });

  describe('timing.globalCooldown (MMO-105)', () => {
    const combat = schemas.CombatConstantsData as JsonSchema;
    const required = combat.required as string[];
    const timing = (combat.properties as JsonSchema).timing as JsonSchema;
    const field = (timing.properties as JsonSchema).globalCooldown as JsonSchema;

    function withGcd(globalCooldown: unknown) {
      return {
        ...COMBAT_CONSTANTS_V1,
        timing: { ...COMBAT_CONSTANTS_V1.timing, globalCooldown },
      };
    }

    it('declares nested timing.globalCooldown in seconds with example 0.75', () => {
      expect(required).not.toContain('timing');
      expect((combat.properties as JsonSchema).globalCooldown).toBeUndefined();
      expect(field.type).toBe('number');
      expect(field.minimum).toBe(0);
      expect(field.example).toBe(0.75);
      expect(String(field.description)).toMatch(/seconds/i);
    });

    it('accepts constants without the field', () => {
      const { timing: _omitted, ...withoutTiming } = COMBAT_CONSTANTS_V1;
      expectValid(validateCombat!, withoutTiming, 'omitted timing');
      const { globalCooldown: _gcd, ...timingRest } = COMBAT_CONSTANTS_V1.timing;
      expectValid(
        validateCombat!,
        { ...COMBAT_CONSTANTS_V1, timing: timingRest },
        'omitted timing.globalCooldown'
      );
    });

    it('accepts 0 and 0.75', () => {
      expectValid(validateCombat!, withGcd(0), 'timing.globalCooldown 0');
      expectValid(validateCombat!, withGcd(0.75), 'timing.globalCooldown 0.75');
    });

    it('rejects negative', () => {
      expect(validateCombat!(withGcd(-0.1))).toBe(false);
    });
  });

  describe('weaponType and weaponVariants (MMO-100)', () => {
    const itemProps = schemas.ItemDefinition.properties as JsonSchema;
    const skillProps = schemas.SkillDefinition.properties as JsonSchema;
    const itemRequired = schemas.ItemDefinition.required as string[];
    const skillRequired = schemas.SkillDefinition.required as string[];

    it('declares optional weaponType enum none | 1h | 2h with default none', () => {
      expect(itemRequired).not.toContain('weaponType');
      expect(itemProps.weaponType).toEqual({
        $ref: '#/components/schemas/WeaponType',
      });
      expect(schemas.WeaponType.enum).toEqual(['none', '1h', '2h']);
      expect(schemas.WeaponType.default).toBe('none');
    });

    it('accepts omitted weaponType and valid enums', () => {
      const { weaponType: _omitted, ...withoutWeaponType } = ITEMS_V1[0];
      expectValid(validateItem!, withoutWeaponType, 'omitted weaponType');
      expectValid(validateItem!, { ...ITEMS_V1[0], weaponType: 'none' }, 'weaponType none');
      expectValid(validateItem!, { ...ITEMS_V1[0], weaponType: '1h' }, 'weaponType 1h');
      expectValid(validateItem!, { ...ITEMS_V1[0], weaponType: '2h' }, 'weaponType 2h');
    });

    it('rejects unknown weaponType', () => {
      expect(validateItem!({ ...ITEMS_V1[0], weaponType: 'dual' })).toBe(false);
    });

    it('declares optional weaponVariants with only 1h and 2h keys', () => {
      expect(skillRequired).not.toContain('weaponVariants');
      expect(skillProps.weaponVariants).toBeDefined();
      expect(schemas.SkillWeaponVariants.additionalProperties).toBe(false);
      const variantProps = schemas.SkillWeaponVariants.properties as JsonSchema;
      expect(variantProps['1h']).toBeDefined();
      expect(variantProps['2h']).toBeDefined();
    });

    it('accepts omitted weaponVariants and valid 1h/2h variants', () => {
      const ranger = SKILLS_V1.find((s) => s.skillId === 'ranger_quickshot')!;
      expect(ranger.weaponVariants).toBeUndefined();
      expectValid(validateSkill!, ranger, 'omitted weaponVariants');
      expectValid(
        validateSkill!,
        {
          ...ranger,
          weaponVariants: {
            '1h': { animationKey: 'ranger_quickshot_1h', damageMultiplier: 1.0 },
            '2h': {
              displacement: { kind: 'dash', maxDistance: 10, durationMs: 600 },
            },
          },
        },
        'valid weaponVariants'
      );
    });

    it('rejects unknown weaponVariants keys, negative values, maxDistance > 30, durationMs <= 0', () => {
      const base = SKILLS_V1[0];
      expect(
        validateSkill!({
          ...base,
          weaponVariants: { '3h': { animationKey: 'nope' } },
        })
      ).toBe(false);
      expect(
        validateSkill!({
          ...base,
          weaponVariants: { '1h': { damageMultiplier: -1 } },
        })
      ).toBe(false);
      expect(
        validateSkill!({
          ...base,
          weaponVariants: { '1h': { range: -1 } },
        })
      ).toBe(false);
      expect(
        validateSkill!({
          ...base,
          weaponVariants: {
            '1h': { displacement: { kind: 'dash', maxDistance: 31, durationMs: 600 } },
          },
        })
      ).toBe(false);
      expect(
        validateSkill!({
          ...base,
          weaponVariants: {
            '1h': { displacement: { kind: 'leap', maxDistance: 5, durationMs: 0 } },
          },
        })
      ).toBe(false);
    });
  });

  describe('identity ids and ResourceId', () => {
    const baseClass = { ...CLASSES_V1[0] };

    it('accepts new class / resonance / element ids the admin can add', () => {
      expectValid(
        validateClass!,
        { ...baseClass, classId: 'new_class', resonance: 'new_resonance' },
        'new class id'
      );
      expectValid(
        validateElement!,
        { ...ELEMENTS_V1[0], elementId: 'void' },
        'new element id'
      );
      expectValid(
        validateResonance!,
        { ...RESONANCES_V1[0], resonanceId: 'harmony' },
        'new resonance id'
      );
      expectValid(
        validateSkill!,
        { ...SKILLS_V1[0], skillId: 'new_class_new_skill', classId: 'new_class' },
        'new skill id'
      );
    });

    it('rejects identity ids that do not match the catalog id pattern', () => {
      expect(validateClass!({ ...baseClass, classId: 'NewClass' })).toBe(false);
      expect(validateClass!({ ...baseClass, classId: 'new-class' })).toBe(false);
      expect(validateClass!({ ...baseClass, classId: '' })).toBe(false);
    });

    it.each(RESOURCE_IDS)('accepts secondaryResource %s', (resourceId) => {
      expectValid(
        validateClass!,
        { ...baseClass, secondaryResource: resourceId },
        `secondaryResource ${resourceId}`
      );
    });

    it('rejects secondaryResource values outside ResourceId', () => {
      expect(validateClass!({ ...baseClass, secondaryResource: 'energy' })).toBe(false);
    });
  });

  describe('Loot catalogs and inventory (MMO-83)', () => {
    it('declares item, monster, and drop-table on CatalogType', () => {
      expect(schemas.CatalogType.enum).toEqual([
        'combat-constants',
        'class',
        'skill',
        'status',
        'element',
        'resonance',
        'item',
        'monster',
        'drop-table',
      ]);
    });

    it('declares ItemRarity enum', () => {
      expect(schemas.ItemRarity.enum).toEqual([
        'common',
        'uncommon',
        'rare',
        'epic',
        'legendary',
      ]);
    });

    it('requires unique wireId >= 1 on ItemDefinition', () => {
      const itemProps = schemas.ItemDefinition.properties as JsonSchema;
      const required = schemas.ItemDefinition.required as string[];
      expect(required).toContain('wireId');
      expect((itemProps.wireId as JsonSchema).type).toBe('integer');
      expect((itemProps.wireId as JsonSchema).minimum).toBe(1);
      expect((itemProps.wireId as JsonSchema).maximum).toBe(2147483647);
      expect(validateItem!({ ...ITEMS_V1[0], wireId: 0 })).toBe(false);
      expect(validateItem!({ ...ITEMS_V1[0], wireId: 2147483648 })).toBe(false);
      const { wireId: _omitted, ...withoutWireId } = ITEMS_V1[0];
      expect(validateItem!(withoutWireId)).toBe(false);
    });

    it('rejects unknown item rarity and drop-table item ids at schema level for chance bounds', () => {
      expect(validateItem!({ ...ITEMS_V1[0], rarity: 'mythic' })).toBe(false);
      expect(validateItem!({ ...ITEMS_V1[0], stackSize: 0 })).toBe(false);
      expect(
        validateDropTable!({
          ...DROP_TABLES_V1[0],
          entries: [{ itemId: 'iron_shard', chance: 1.5, minQuantity: 1, maxQuantity: 1 }],
        })
      ).toBe(false);
    });

    it('validates InventoryEntry and CharacterRecord inventory', () => {
      expectValid(
        validateInventoryEntry!,
        { itemId: 'iron_shard', quantity: 2 },
        'inventory entry'
      );
      expect(validateInventoryEntry!({ itemId: '', quantity: 1 })).toBe(false);
      expect(validateInventoryEntry!({ itemId: 'iron_shard', quantity: 0 })).toBe(false);
      expect(schemas.CharacterRecord.required as string[]).toContain('inventory');
      const saveProps = schemas.CharacterSaveRequest.properties as JsonSchema;
      expect(saveProps.inventory).toBeDefined();
    });
  });
});
