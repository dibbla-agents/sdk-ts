import { ZodTypeAny } from 'zod';

/**
 * A limit on how many validation issues Zod may collect (CVE-2023-54404).
 *
 * Zod reports every invalid element of a list. A 4 MB payload, which is all
 * one gRPC message may carry, holds two million of them, and their issues
 * exhaust the worker's heap. Zod itself only stops early for lists that
 * declare a .max(). So a list, set, map, record, rest or catchall that has
 * collected MAX_ISSUES issues stops here, keeps the first few and fails.
 *
 * It fails as a value, not as an exception: a union still tries its other
 * options and .catch() still catches.
 */

export const MAX_ISSUES = 1000;
const KEPT_ISSUES = 10;

/* eslint-disable @typescript-eslint/no-explicit-any */

/** The definition fields holding a schema that runs once per entry of the data. */
const REPEATED: Record<string, string[]> = {
  array: ['element'],
  set: ['valueType'],
  map: ['keyType', 'valueType'],
  record: ['keyType', 'valueType'],
  tuple: ['rest'],
  object: ['catchall'],
};

class TooManyIssues extends Error {}

/** Issues including those nested in a failed union or key, which Zod wraps in one. */
function countIssues(issues: any[]): number {
  let n = issues.length;
  for (const issue of issues) {
    if (Array.isArray(issue.errors)) for (const option of issue.errors) n += countIssues(option);
    if (Array.isArray(issue.issues)) n += countIssues(issue.issues);
  }
  return n;
}

function limitContainer(schema: any, fields: string[]): void {
  const zod = schema._zod;
  let count = 0;

  // A private copy of the container whose entry schemas count what they
  // report. The entry schemas themselves are left alone: they may be used
  // elsewhere, such as in a union where failing is normal.
  const counting = (entry: any): any => {
    const run = (payload: any, ctx: any): any => {
      const result = entry._zod.run(payload, ctx);
      if (!(result instanceof Promise) && result.issues.length > 0) {
        count += countIssues(result.issues);
        if (count > MAX_ISSUES) throw new TooManyIssues();
      }
      return result;
    };
    return Object.create(entry, { _zod: { value: Object.create(entry._zod, { run: { value: run } }) } });
  };
  const def = { ...zod.def };
  for (const field of fields) def[field] = counting(def[field]);
  const copy = new zod.constr(def);

  const original = zod.run;
  zod.run = (payload: any, ctx: any): any => {
    // Only the synchronous parsing the SDK does; parseAsync is the author's own.
    if (ctx?.async !== false) return original(payload, ctx);
    const outer = count; // recursive schemas nest inside themselves
    const before = payload.issues.length;
    const input = payload.value;
    count = 0;
    try {
      return copy._zod.run(payload, ctx);
    } catch (err) {
      if (!(err instanceof TooManyIssues)) throw err;
      payload.issues.length = Math.min(payload.issues.length, before + KEPT_ISSUES);
      payload.issues.push({ code: 'custom', message: `more than ${MAX_ISSUES} validation errors, stopped checking`, input, inst: schema, path: [], continue: false });
      return payload;
    } finally {
      count = outer;
    }
  };
}

const limited = new WeakSet<object>();

/** Applies the limit to every container reachable from a schema, once each. */
export function limitIssues(schema: ZodTypeAny): void {
  const pending: any[] = [schema];
  while (pending.length > 0) {
    const s = pending.pop();
    if (limited.has(s)) continue;
    limited.add(s);
    const def = s._zod.def;
    const children = [...Object.values(def), ...Object.values(def.shape ?? {}), ...(def.options ?? []), ...(def.items ?? [])];
    if (def.type === 'lazy') children.push(s._zod.innerType);
    for (const child of children) if ((child as any)?._zod?.def) pending.push(child);

    const fields = (REPEATED[def.type] ?? []).filter((f) => def[f]);
    if (fields.length > 0) limitContainer(s, fields);
  }
}
