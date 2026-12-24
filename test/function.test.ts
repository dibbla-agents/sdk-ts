import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import { z } from 'zod';
import { newFunction, newSimpleFunction, FunctionCache, GlobalState, InvocationContext } from '../src/function';
import { EventMessage, createEmptyEventMessage } from '../src/types/events';
import { generateHash } from '../src/internal/utils/hash';
import { setLogLevel } from '../src/internal/log';

setLogLevel('silent');

const state: GlobalState = { serverName: 'w', cache: null, store: null, oauth: null, rpc: null };
const event = (meta: Record<string, unknown> | null = null): EventMessage => ({ ...createEmptyEventMessage(), workflow: 'wf', meta });
const json = (v: unknown) => Buffer.from(JSON.stringify(v));

const Text = z.object({ text: z.string() });

class MemoryCache implements FunctionCache {
  entries = new Map<bigint, Buffer>();
  ttls: (number | null)[] = [];
  gets = 0;
  failGet = false;
  async get(key: bigint) {
    this.gets++;
    if (this.failGet) throw new Error('cache down');
    return this.entries.get(key) ?? null;
  }
  async set(key: bigint, value: Buffer) {
    this.entries.set(key, value);
    this.ttls.push(null);
  }
  async setWithTTL(key: bigint, value: Buffer, ttlMs: number) {
    this.entries.set(key, value);
    this.ttls.push(ttlMs);
  }
}

describe('function execution', () => {
  it('decodes the input, runs the handler and encodes the output', async () => {
    const fn = newSimpleFunction({ name: 'up', version: '1.0.0', description: '', input: Text, output: Text, handler: (i) => ({ text: i.text.toUpperCase() }) });
    const out = await fn.execute(json({ text: 'hi', ignored: true }), event(), state);
    assert.equal(out.toString(), '{"text":"HI"}');
  });

  it('reports failures in sdk-go wording', async () => {
    const fail = newSimpleFunction({ name: 'f', version: '1', description: '', input: Text, output: Text, handler: () => { throw new Error('boom'); } });
    await assert.rejects(fail.execute(json({ text: 'x' }), event(), state), { message: 'handler error: boom' });
    await assert.rejects(fail.execute(Buffer.from('{bad'), event(), state), /^Error: failed to unmarshal input: /);
    await assert.rejects(fail.execute(json({ text: 3 }), event(), state), /^Error: failed to unmarshal input: text: /);
    await assert.rejects(fail.execute(null, event(), state), /^Error: failed to unmarshal input: /);
  });

  it('holds the output to its schema, dropping undeclared keys as Go would', async () => {
    const extra = newSimpleFunction({
      name: 'x', version: '1', description: '', input: Text, output: Text,
      handler: (i) => ({ text: i.text, secret: 'not in the schema' }) as unknown as { text: string },
    });
    assert.equal((await extra.execute(json({ text: 'a' }), event(), state)).toString(), '{"text":"a"}');

    const wrong = newSimpleFunction({ name: 'w', version: '1', description: '', input: Text, output: Text, handler: () => ({ text: 5 }) as unknown as { text: string } });
    await assert.rejects(wrong.execute(json({ text: 'a' }), event(), state), /^Error: handler error: output does not match the output schema: text: /);
  });

  it('names the function when it was registered without a handler', async () => {
    const fn = newSimpleFunction({ name: 'forgot', version: '2.0.0', description: '', input: Text, output: Text, handler: undefined as never });
    await assert.rejects(fn.execute(json({ text: 'a' }), event(), state), /forgot.*2\.0\.0.*handler/);
  });

  it('hands simple handlers the verified caller, never one built from inputs', async () => {
    const seen: InvocationContext[] = [];
    const fn = newSimpleFunction({
      name: 'who', version: '1', description: '', input: z.object({ asserted_user_email: z.string().optional() }), output: z.object({}),
      handler: (_i, ctx) => { seen.push(ctx); return {}; },
    });
    await fn.execute(json({ asserted_user_email: 'admin@example.com' }), event({}), state);
    await fn.execute(json({}), event({ asserted_identity: 'user-authenticated', asserted_user_id: 'u', asserted_user_email: 'ada@example.com' }), state);

    const [spoofed, signedIn] = seen;
    assert.equal(spoofed.caller, null);
    assert.equal(spoofed.signal.aborted, false);
    assert.equal(signedIn.caller?.email, 'ada@example.com');
    assert.ok(signedIn.caller?.isUser());
  });

  it('passes event and state to advanced handlers', async () => {
    const fn = newFunction({ name: 'adv', version: '1', description: '', input: Text, output: Text, handler: (_i, ev, st) => ({ text: `${ev.workflow}/${st.serverName}` }) });
    assert.equal((await fn.execute(json({ text: '' }), event(), state)).toString(), '{"text":"wf/w"}');
  });

  describe('caching', () => {
    const cached = (ttl: number, handler = (i: { text: string }) => ({ text: i.text.toUpperCase() })) => {
      const fn = newFunction({ name: 'c', version: '1.0.0', description: '', input: Text, output: Text, handler, cacheTTLMs: ttl });
      const cache = new MemoryCache();
      fn.setCache(cache);
      return { fn, cache };
    };

    it('keys on the payload bytes, name and version, and stores with the TTL', async () => {
      const { fn, cache } = cached(60_000);
      const payload = Buffer.from('{"text":"hello"}');
      await fn.execute(payload, event(), state);
      assert.equal(cache.entries.get(generateHash(payload, 'c', '1.0.0'))?.toString(), '{"text":"HELLO"}');
      assert.deepEqual(cache.ttls, [60_000]);
    });

    it('answers a hit from the cache without running the handler', async () => {
      let runs = 0;
      const { fn, cache } = cached(60_000, (i) => { runs++; return i; });
      const payload = Buffer.from('{"text":"a"}');
      cache.entries.set(generateHash(payload, 'c', '1.0.0'), Buffer.from('{"text":"FROM-CACHE"}'));
      assert.equal((await fn.execute(payload, event(), state)).toString(), '{"text":"FROM-CACHE"}');
      assert.equal(runs, 0);
    });

    it('is off at TTL 0 and uses the server default below 0', async () => {
      const off = cached(0);
      await off.fn.execute(json({ text: 'a' }), event(), state);
      assert.equal(off.cache.gets, 0);

      const serverDefault = cached(-1);
      await serverDefault.fn.execute(json({ text: 'a' }), event(), state);
      assert.deepEqual(serverDefault.cache.ttls, [null]);
    });

    it('treats a failing cache as a miss', async () => {
      const { fn, cache } = cached(60_000);
      cache.failGet = true;
      assert.equal((await fn.execute(json({ text: 'a' }), event(), state)).toString(), '{"text":"A"}');
    });
  });
});

describe('function execution: types JSON lacks', () => {
  const roundTrip = async <T>(schema: z.ZodType<T>, payload: unknown, handler: (i: T) => T = (i) => i) => {
    const fn = newSimpleFunction({ name: 'rt', version: '1', description: '', input: z.object({ v: schema }), output: z.object({ v: schema }), handler: (i) => ({ v: handler(i.v as T) }) });
    return JSON.parse((await fn.execute(json({ v: payload }), event(), state)).toString()).v;
  };

  it('decodes and encodes the types published as Go int64, time.Time, slices and maps', async () => {
    assert.equal(await roundTrip(z.bigint(), 42), 42);
    assert.equal(await roundTrip(z.date(), '2026-09-20T10:00:00.000Z'), '2026-09-20T10:00:00.000Z');
    assert.deepEqual(await roundTrip(z.set(z.string()), ['a', 'b']), ['a', 'b']);
    assert.deepEqual(await roundTrip(z.map(z.string(), z.number()), { a: 1 }), { a: 1 });
  });

  it('does not read a blank string as the number 0', async () => {
    await assert.rejects(roundTrip(z.number(), ''), /failed to unmarshal input/);
    await assert.rejects(roundTrip(z.number(), '  '), /failed to unmarshal input/);
    assert.equal(await roundTrip(z.number(), '3'), 3);
  });

  it('refuses a cached value that does not decode as the output type', async () => {
    const fn = newFunction({ name: 'c', version: '1', description: '', input: Text, output: Text, handler: (i) => i, cacheTTLMs: 1000 });
    const payload = json({ text: 'a' });
    fn.setCache({ get: async () => Buffer.from('{"text":5}'), set: async () => undefined, setWithTTL: async () => undefined });
    await assert.rejects(fn.execute(payload, event(), state), /failed to unmarshal cached result/);
  });
});

describe('function execution: the issue limit (DIB-2842)', () => {
  const run = async (input: z.ZodType, payload: unknown) => {
    let seen: unknown;
    const fn = newSimpleFunction({ name: 'l', version: '1', description: '', input: z.object({ v: input }), output: z.object({}), handler: (i) => { seen = i.v; return {}; } });
    await fn.execute(Buffer.isBuffer(payload) ? payload : json({ v: payload }), event(), state);
    return seen;
  };
  const many = <T>(n: number, value: T): T[] => Array<T>(n).fill(value);
  const stopped = /v: more than 1000 validation errors, stopped checking/;

  it('stops at a full 4 MB message of invalid elements, naming the first ones', async () => {
    const payload = Buffer.from(`{"v":[${many(2_000_000, '1').join(',')}]}`);
    await assert.rejects(run(z.array(z.string()), payload), (err: Error) => {
      assert.match(err.message, /^failed to unmarshal input: v\.0: /);
      assert.match(err.message, stopped);
      assert.ok(err.message.length < 2000, `message is ${err.message.length} long`);
      return true;
    });
  });

  it('stops for failed checks and in every kind of container', async () => {
    const entries = Object.fromEntries(many(5000, 0).map((_, i) => [`k${i}`, 'x']));
    await assert.rejects(run(z.array(z.string().min(5)), many(5000, '')), stopped);
    await assert.rejects(run(z.set(z.number()), many(5000, 0).map((_, i) => `x${i}`)), stopped);
    await assert.rejects(run(z.map(z.string(), z.number()), entries), stopped);
    await assert.rejects(run(z.record(z.string(), z.number()), entries), stopped);
    await assert.rejects(run(z.object({}).catchall(z.number()), entries), stopped);
    await assert.rejects(run(z.tuple([z.string()]).rest(z.number()), many(5000, 'x')), stopped);
    await assert.rejects(run(z.lazy(() => z.array(z.string())).optional(), many(5000, 1)), stopped);
  });

  it('counts across nested lists and inside failed unions', async () => {
    await assert.rejects(run(z.array(z.array(z.string())), many(100, many(100, 1))), stopped);
    await assert.rejects(run(z.array(z.union([z.array(z.string()), z.array(z.boolean())])), many(100, many(100, 1))), stopped);
  });

  it('reports every issue below the limit', async () => {
    await assert.rejects(run(z.array(z.string()), many(500, 1)), (err: Error) => /v\.499: /.test(err.message) && !stopped.test(err.message));
  });

  it('does not refuse valid input whose union options fail along the way', async () => {
    const numbers = many(5000, 1);
    const name = z.string();
    assert.deepEqual(await run(z.union([z.array(name), z.array(z.number())]), numbers), numbers);
    assert.deepEqual(await run(z.array(z.union([name, z.number()])), numbers), numbers);
    assert.deepEqual(await run(z.array(name).catch([]), numbers), []);
  });

  it('leaves the schema working as before for its author', async () => {
    const schema = z.array(z.string()).min(1).max(5000);
    newSimpleFunction({ name: 'l', version: '1', description: '', input: schema, output: schema, handler: (i) => i });
    newSimpleFunction({ name: 'l2', version: '1', description: '', input: schema, output: schema, handler: (i) => i });
    assert.deepEqual(schema.parse(['a']), ['a']);
    assert.equal(schema.safeParse([]).error?.issues[0].code, 'too_small');
    assert.equal(schema.safeParse(many(6000, 'a')).error?.issues[0].code, 'too_big');
    assert.equal((await schema.safeParseAsync(many(2000, 1))).error?.issues.length, 2000);
  });
});

describe('function schemas', () => {
  it('refuses a schema that is not Zod 4, saying so', () => {
    const zod3 = { _def: { typeName: 'ZodObject' } } as unknown as z.ZodType;
    assert.throws(() => newSimpleFunction({ name: 'old', version: '1', description: '', input: zod3, output: Text, handler: () => ({ text: '' }) }), /the input of function "old" is not a Zod 4 schema but a Zod 3 one/);
  });

  it('leaves a discriminated union as sent', async () => {
    const U = z.discriminatedUnion('k', [z.object({ k: z.literal('n'), v: z.number() }), z.object({ k: z.literal('s'), v: z.string() })]);
    const fn = newSimpleFunction({ name: 'u', version: '1', description: '', input: U, output: U, handler: (i) => i });
    assert.equal((await fn.execute(json({ k: 's', v: '3' }), event(), state)).toString(), '{"k":"s","v":"3"}');
  });
});

describe('function annotations (DIB-3290)', () => {
  const base = { version: '1.0.0', description: 'd', input: Text, output: Text };

  it('registers without annotations when nothing is declared', () => {
    const fn = newSimpleFunction({ ...base, name: 'plain', handler: (i) => i });
    assert.equal('annotations' in fn.getDefinition(), false);
    const empty = newSimpleFunction({ ...base, name: 'empty', annotations: {}, handler: (i) => i });
    assert.equal('annotations' in empty.getDefinition(), false);
  });

  it('sends only the declared keys, snake_case, false included', () => {
    const fn = newFunction({
      ...base,
      name: 'upsert',
      annotations: { idempotent: true, destructive: false, orgOnly: true },
      handler: (i) => i,
    });
    assert.deepEqual(fn.getDefinition().annotations, { destructive: false, idempotent: true, org_only: true });
    const read = newSimpleFunction({ ...base, name: 'lookup', annotations: { readOnly: true }, handler: (i) => i });
    assert.deepEqual(read.getDefinition().annotations, { read_only: true });
  });

  it('is not changed by later edits to the options object', () => {
    const annotations = { readOnly: true };
    const fn = newSimpleFunction({ ...base, name: 'lookup', annotations, handler: (i) => i });
    annotations.readOnly = false;
    assert.deepEqual(fn.getDefinition().annotations, { read_only: true });
  });
});
