import type { Issue } from '../errors.js';
import { isPlainObject } from '../json.js';
import { isValidName, NAME_RULE } from '../ids.js';

/**
 * Typed field definitions shared by every execution model (ECS components today;
 * state-machine context, event payloads and UI state later).
 */
export type FieldDef =
  | { type: 'number'; default?: number }
  | { type: 'integer'; default?: number }
  | { type: 'boolean'; default?: boolean }
  | { type: 'string'; default?: string }
  | { type: 'vector'; size: 2 | 3; default?: number[] }
  | { type: 'array'; items: FieldDef; default?: unknown[] }
  | { type: 'object'; fields: Record<string, FieldDef>; default?: Record<string, unknown> };

export type FieldType = FieldDef['type'];
export const FIELD_TYPES: readonly FieldType[] = ['number', 'integer', 'boolean', 'string', 'vector', 'array', 'object'];

/** Accept the shorthand `"number"` for `{ type: "number" }`. */
export function normalizeFieldDef(input: unknown): FieldDef {
  if (typeof input === 'string') {
    if (input === 'vector2') return { type: 'vector', size: 2 };
    if (input === 'vector3') return { type: 'vector', size: 3 };
    return { type: input } as FieldDef;
  }
  return input as FieldDef;
}

export function validateFieldDef(def: unknown, path: string): Issue[] {
  if (!isPlainObject(def)) return [{ path, message: 'field definition must be an object or a type name' }];
  const type = def.type as FieldType;
  if (!FIELD_TYPES.includes(type)) {
    return [{ path: `${path}.type`, message: `unknown type "${String(def.type)}" (expected one of ${FIELD_TYPES.join(', ')})` }];
  }
  const issues: Issue[] = [];
  const f = def as FieldDef;
  if (f.type === 'vector' && f.size !== 2 && f.size !== 3) {
    issues.push({ path: `${path}.size`, message: 'vector size must be 2 or 3' });
  }
  if (f.type === 'array') issues.push(...validateFieldDef(normalizeFieldDef(f.items), `${path}.items`));
  if (f.type === 'object') {
    if (!isPlainObject(f.fields)) issues.push({ path: `${path}.fields`, message: 'object type requires "fields"' });
    else {
      for (const [name, sub] of Object.entries(f.fields)) {
        if (!isValidName(name)) issues.push({ path: `${path}.fields.${name}`, message: `invalid field name: ${NAME_RULE}` });
        issues.push(...validateFieldDef(normalizeFieldDef(sub), `${path}.fields.${name}`));
      }
    }
  }
  if (issues.length === 0 && f.default !== undefined) {
    issues.push(...validateValue(f, f.default, `${path}.default`));
  }
  return issues;
}

/** Validate a runtime value against a field definition. */
export function validateValue(def: FieldDef, value: unknown, path: string): Issue[] {
  const bad = (expected: string): Issue[] => [{ path, message: `expected ${expected}, got ${describe(value)}` }];
  switch (def.type) {
    case 'number':
      return typeof value === 'number' && Number.isFinite(value) ? [] : bad('a finite number');
    case 'integer':
      return Number.isSafeInteger(value) ? [] : bad('an integer');
    case 'boolean':
      return typeof value === 'boolean' ? [] : bad('a boolean');
    case 'string':
      return typeof value === 'string' ? [] : bad('a string');
    case 'vector':
      return Array.isArray(value) && value.length === def.size && value.every((n) => typeof n === 'number' && Number.isFinite(n))
        ? []
        : bad(`a vector of ${def.size} finite numbers`);
    case 'array': {
      if (!Array.isArray(value)) return bad('an array');
      const items = normalizeFieldDef(def.items);
      return value.flatMap((v, i) => validateValue(items, v, `${path}[${i}]`));
    }
    case 'object': {
      if (!isPlainObject(value)) return bad('an object');
      const issues: Issue[] = [];
      for (const key of Object.keys(value)) {
        if (!(key in def.fields)) issues.push({ path: `${path}.${key}`, message: 'unknown field' });
      }
      for (const [key, sub] of Object.entries(def.fields)) {
        const subDef = normalizeFieldDef(sub);
        if (key in value) issues.push(...validateValue(subDef, value[key], `${path}.${key}`));
        else if (defaultValue(subDef) === undefined) issues.push({ path: `${path}.${key}`, message: 'missing required field' });
      }
      return issues;
    }
  }
}

/** The value used when a field is omitted. Returns undefined when the field is required. */
export function defaultValue(def: FieldDef): unknown {
  if (def.default !== undefined) return structuredClone(def.default);
  switch (def.type) {
    case 'number':
    case 'integer':
      return 0;
    case 'boolean':
      return false;
    case 'string':
      return '';
    case 'vector':
      return new Array(def.size).fill(0);
    case 'array':
      return [];
    case 'object': {
      const out: Record<string, unknown> = {};
      for (const [k, sub] of Object.entries(def.fields)) {
        const v = defaultValue(normalizeFieldDef(sub));
        if (v === undefined) return undefined;
        out[k] = v;
      }
      return out;
    }
  }
}

function describe(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return `array(${value.length})`;
  if (typeof value === 'number' && !Number.isFinite(value)) return String(value);
  if (typeof value === 'string') return `string ${JSON.stringify(value.length > 20 ? value.slice(0, 20) + '…' : value)}`;
  return typeof value === 'object' ? 'object' : `${typeof value} ${String(value)}`;
}
