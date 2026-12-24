import { ZodTypeAny } from 'zod';

/**
 * Zod schemas → the flattened type schema sdk-go publishes as a function's
 * inputs_type/outputs_type (sdk-go basefunction.getTypeSchema, as of #14).
 *
 * Keys are the JSON names a caller sends, dotted into nested objects; values
 * are Go type spellings, which is what the engine parses:
 *
 *   { "text": "string", "count": "int", "ratio": "float64", "flag": "bool",
 *     "tags": "[]string",                 // an array, under the key the decoder reads
 *     "items": "[]object",                // an array of objects...
 *     "items[].name": "string",           // ...whose elements are described under "[]"
 *     "attrs[map]": "map[string]string",
 *     "nested.inner": "string" }
 *
 * Go names object element types by package ("[]main.Item"); a Zod object has
 * no name, so it is "object". The engine keeps only what follows the last
 * "." and treats every non-primitive name alike.
 *
 * Input schemas describe what a caller sends, output schemas what the
 * handler returns: for a pipeline that is its input and output side
 * respectively.
 */

type Side = 'input' | 'output';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const def = (t: ZodTypeAny): any => t._zod.def;

/** Refuses anything but a Zod 4 schema, naming the likely cause. */
export function assertZod4(schema: unknown, what: string): void {
  if ((schema as Partial<ZodTypeAny> | undefined)?._zod?.def) return;
  const zod3 = (schema as { _def?: { typeName?: unknown } } | undefined)?._def?.typeName !== undefined;
  throw new Error(`${what} is not a Zod 4 schema${zod3 ? ' but a Zod 3 one' : ''}: import z from '@dibbla/sdk-ts', or from zod 4`);
}

/**
 * The side of a pipe that has a shape. z.string().transform(f) is a pipe into
 * a bare transform and z.preprocess(f, schema) a pipe out of one; a transform
 * says nothing about types, so both are described by their schema.
 */
export function pipeSide(t: ZodTypeAny, side: Side): ZodTypeAny {
  const { in: from, out: to } = def(t);
  if (side === 'input') return def(from).type === 'transform' ? to : from;
  return def(to).type === 'transform' ? from : to;
}

/** Strips wrappers that do not change the JSON shape. */
function unwrap(t: ZodTypeAny, side: Side): ZodTypeAny {
  for (;;) {
    switch (def(t).type) {
      case 'optional':
      case 'nullable':
      case 'default':
      case 'prefault':
      case 'nonoptional':
      case 'catch':
      case 'readonly':
      case 'promise':
        t = def(t).innerType;
        break;
      case 'pipe':
        t = pipeSide(t, side);
        break;
      case 'lazy':
        t = def(t).getter();
        break;
      default:
        return t;
    }
  }
}

const INTEGER_FORMATS = ['safeint', 'int32', 'uint32'];

/** z.int() is a format of its own; z.number().int() carries it as a check. */
function isInteger(d: { format?: string; checks?: { _zod: { def: { format?: string } } }[] }): boolean {
  const formats = [d.format, ...(d.checks ?? []).map((c) => c._zod.def.format)];
  return formats.some((f) => f !== undefined && INTEGER_FORMATS.includes(f));
}

function literalType(value: unknown): string {
  switch (typeof value) {
    case 'string':
      return 'string';
    case 'number':
      return Number.isInteger(value) ? 'int' : 'float64';
    case 'boolean':
      return 'bool';
    default:
      return 'interface {}';
  }
}

/** The Go spelling of a type, as reflect.Type.String() would print it. */
function goType(t: ZodTypeAny, side: Side): string {
  t = unwrap(t, side);
  const d = def(t);
  switch (d.type) {
    case 'string':
    case 'template_literal':
      return 'string';
    case 'number':
      return isInteger(d) ? 'int' : 'float64';
    case 'bigint':
      return 'int64';
    case 'boolean':
      return 'bool';
    case 'date':
      return 'time.Time';
    case 'literal': {
      const types = new Set((d.values as unknown[]).map(literalType));
      return types.size === 1 ? [...types][0] : 'interface {}';
    }
    case 'enum': {
      const values = Object.values(d.entries as Record<string, unknown>);
      // TypeScript numeric enums map names back to numbers; the numbers are the values.
      return values.some((v) => typeof v === 'number') ? 'int' : 'string';
    }
    case 'object':
      return 'object';
    case 'array':
      return `[]${goType(d.element, side)}`;
    case 'set':
      return `[]${goType(d.valueType, side)}`;
    case 'tuple':
      return '[]interface {}';
    case 'record':
      return `map[string]${goType(d.valueType, side)}`;
    case 'map':
      return `map[${goType(d.keyType, side)}]${goType(d.valueType, side)}`;
    default:
      // Object-shaped unions and intersections are objects; other unions,
      // any, unknown, null, undefined, ... have no Go equivalent.
      return objectParts(t, side) ? 'object' : 'interface {}';
  }
}

/** The object shapes a type combines into one object, or null if it is not one. */
function objectParts(t: ZodTypeAny, side: Side): ZodTypeAny[] | null {
  t = unwrap(t, side);
  const d = def(t);
  switch (d.type) {
    case 'object':
      return [t];
    case 'intersection': {
      const left = objectParts(d.left, side);
      const right = objectParts(d.right, side);
      return left && right ? [...left, ...right] : null;
    }
    case 'union': {
      // Go has no unions; publish every field any option can carry.
      const parts = (d.options as ZodTypeAny[]).map((o) => objectParts(o, side));
      return parts.every((p) => p !== null) ? parts.flat() as ZodTypeAny[] : null;
    }
    default:
      return null;
  }
}

function buildSchema(t: ZodTypeAny, path: string, result: Record<string, string>, side: Side): void {
  t = unwrap(t, side);
  const parts = def(t).type === 'object' ? null : objectParts(t, side);
  if (parts) {
    for (const part of parts) buildSchema(part, path, result, side);
    return;
  }
  if (def(t).type === 'object') {
    const shape = def(t).shape as Record<string, ZodTypeAny>;
    for (const [name, field] of Object.entries(shape)) {
      processField(field, path ? `${path}.${name}` : name, result, side);
    }
    return;
  }
  result[path || 'type'] = goType(t, side);
}

function processField(t: ZodTypeAny, path: string, result: Record<string, string>, side: Side): void {
  t = unwrap(t, side);
  if (objectParts(t, side)) {
    buildSchema(t, path, result, side);
    return;
  }
  switch (def(t).type) {
    case 'array':
    case 'set':
      processArrayField(t, path, result, side);
      return;
    case 'record':
    case 'map':
      result[`${path}[map]`] = goType(t, side);
      return;
    default:
      result[path] = goType(t, side);
  }
}

/**
 * An array is declared under its own key — the key a caller sends — with an
 * array type. The bracketed path only describes what is inside object (or
 * nested array) elements. Declaring the array only at "path[]" advertised a
 * key no decoder reads (sdk-go #14).
 */
function processArrayField(t: ZodTypeAny, path: string, result: Record<string, string>, side: Side): void {
  result[path] = goType(t, side);
  const d = def(t);
  const element = unwrap(d.type === 'set' ? d.valueType : d.element, side);
  const elementPath = `${path}[]`;
  if (objectParts(element, side)) {
    buildSchema(element, elementPath, result, side);
    return;
  }
  switch (def(element).type) {
    case 'array':
    case 'set':
      processArrayField(element, elementPath, result, side);
      break;
  }
}

/** The flattened type schema of a Zod schema; see the module comment. */
export function zodToFlattenedSchema(schema: ZodTypeAny, side: Side = 'input'): Record<string, string> {
  const result: Record<string, string> = {};
  buildSchema(schema, '', result, side);
  return result;
}

/** The flattened type schema as the JSON string sent in a function definition. */
export function zodToSchemaString(schema: ZodTypeAny, side: Side = 'input'): string {
  return JSON.stringify(zodToFlattenedSchema(schema, side));
}
