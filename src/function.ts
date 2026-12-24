import { z, ZodTypeAny } from 'zod';
import { EventMessage, FunctionDefinition, WireFunctionAnnotations } from './types/events';
import { generateHash } from './internal/utils/hash';
import { limitIssues } from './internal/utils/issue-limit';
import { assertZod4, def, pipeSide, zodToSchemaString } from './internal/utils/schema';
import { log } from './internal/log';
import { Caller, callerFromEvent } from './caller';

/**
 * Coerce input data to match the expected Zod schema types.
 * This handles the common case where JSON/gRPC transports serialize
 * numbers and booleans as strings.
 */
function coerceToSchema(data: unknown, schema: ZodTypeAny): unknown {
  if (data === null || data === undefined) {
    return data;
  }

  const d = def(schema);
  const type = d.type;

  // Unwrap wrapper types
  if (type === 'optional' || type === 'nullable' || type === 'default' || type === 'prefault' || type === 'nonoptional' || type === 'readonly') {
    return coerceToSchema(data, d.innerType);
  }

  // Transforms and pipes read their input side
  if (type === 'pipe') {
    return coerceToSchema(data, pipeSide(schema, 'input'));
  }

  // Coerce string to number. A blank string is not a number (Number('') is 0).
  if (type === 'number' && typeof data === 'string') {
    if (data.trim() === '') return data;
    const num = Number(data);
    return isNaN(num) ? data : num;
  }

  // Coerce string to boolean
  if (type === 'boolean' && typeof data === 'string') {
    if (data === 'true') return true;
    if (data === 'false') return false;
    return data;
  }

  // Coerce to bigint: published as Go int64, so callers send JSON numbers.
  if (type === 'bigint' && (typeof data === 'string' || (typeof data === 'number' && Number.isInteger(data)))) {
    try {
      return BigInt(data);
    } catch {
      return data;
    }
  }

  // Coerce to Date: published as time.Time, which travels as an RFC 3339 string.
  if (type === 'date' && typeof data === 'string') {
    const date = new Date(data);
    return isNaN(date.getTime()) ? data : date;
  }

  // Sets and maps are published as Go slices and maps: JSON arrays and objects.
  if (type === 'set' && Array.isArray(data)) {
    const valueType = d.valueType as ZodTypeAny;
    return new Set(data.map((item) => coerceToSchema(item, valueType)));
  }
  if (type === 'map' && typeof data === 'object' && !Array.isArray(data)) {
    const valueType = d.valueType as ZodTypeAny;
    return new Map(Object.entries(data as Record<string, unknown>).map(([k, v]) => [k, coerceToSchema(v, valueType)]));
  }

  // Recurse into objects
  if (type === 'object' && typeof data === 'object' && data !== null && !Array.isArray(data)) {
    const shape = d.shape as Record<string, ZodTypeAny>;
    const result: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(data as Record<string, unknown>)) {
      if (Object.prototype.hasOwnProperty.call(shape, key)) {
        result[key] = coerceToSchema(value, shape[key]);
      } else {
        result[key] = value;
      }
    }
    return result;
  }

  // Recurse into arrays
  if (type === 'array' && Array.isArray(data)) {
    const itemSchema = d.element;
    return data.map(item => coerceToSchema(item, itemSchema));
  }

  // Handle unions - try each option. A discriminated union is left as sent:
  // the first option need not be the one its discriminator picks.
  if (type === 'union' && !d.discriminator) {
    const options = d.options as ZodTypeAny[];
    for (const option of options) {
      const coerced = coerceToSchema(data, option);
      // If coercion changed something, use it
      if (coerced !== data) {
        return coerced;
      }
    }
  }

  return data;
}

/**
 * GlobalState provides access to SDK services within function handlers.
 */
export interface GlobalState {
  serverName: string;
  cache: CacheClient | null;
  store: StoreClient | null;
  oauth: OAuthClient | null;
  rpc: RpcClient | null;
}

/** For requests that wait for a response: a timeout (default 30s) and/or a signal. */
export interface RequestOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
}

// Forward declarations for service clients
export interface CacheClient {
  /** The cached value, or null on a miss (including a lookup that timed out). */
  get(key: bigint, options?: RequestOptions): Promise<Buffer | null>;
  set(key: bigint, value: Buffer): Promise<void>;
  setWithTTL(key: bigint, value: Buffer, ttlMs: number): Promise<void>;
  getByString(key: string, options?: RequestOptions): Promise<Buffer | null>;
  setByString(key: string, value: Buffer, ttlSeconds?: number): Promise<void>;
}

export interface StoreClient {
  /** The stored value, or null when there is none. Throws if no answer arrives in time. */
  get(workflowId: string, key: string, options?: RequestOptions): Promise<Buffer | null>;
  set(workflowId: string, key: string, value: Buffer): Promise<void>;
  getString(workflowId: string, key: string, options?: RequestOptions): Promise<string | null>;
  setString(workflowId: string, key: string, value: string): Promise<void>;
}

export interface OAuthClient {
  getAccessToken(provider: OAuthProvider, runId: string, options?: RequestOptions): Promise<OAuthTokenResponse>;
  getConnectedProviders(runId: string, options?: RequestOptions): Promise<Record<string, OAuthProviderStatus>>;
  isProviderConnected(provider: OAuthProvider, runId: string, options?: RequestOptions): Promise<boolean>;
}

export interface RpcClient {
  sendStatusEvent(eventState: EventMessage, text: string, payload?: unknown): Promise<void>;
  call(timeoutMinutes: number, node: ExecutionNode, eventState: EventMessage, payload: unknown, options?: { signal?: AbortSignal }): Promise<Buffer>;
}

export type OAuthProvider = 'google' | 'microsoft' | 'github';

export interface OAuthTokenResponse {
  accessToken: string;
  tokenType: string;
  expiresAt: number;
  provider: string;
}

export interface OAuthProviderStatus {
  connected: boolean;
  email: string;
  lastUsed: number | null;
  scopes: string;
}

export interface ExecutionNode {
  id: string;
  type: string;
  data: {
    function: {
      name: string;
      version: string;
      server: string;
    };
  };
}

/**
 * FunctionCache interface for function-level caching.
 */
export interface FunctionCache {
  get(key: bigint): Promise<Buffer | null>;
  set(key: bigint, value: Buffer): Promise<void>;
  setWithTTL(key: bigint, value: Buffer, ttlMs: number): Promise<void>;
}

/**
 * What a simple function's handler learns about the invocation besides its input.
 */
export interface InvocationContext {
  /**
   * The platform-verified caller, or null when none was asserted (e.g. an
   * invocation inside a workflow run). Never derived from the input.
   */
  caller: Caller | null;
  /**
   * Cancellation for the invocation. The platform sends no deadline for
   * function calls today, so it never aborts yet; pass it to your I/O anyway
   * and a deadline will reach it without changing your handler.
   */
  signal: AbortSignal;
  /** The raw invocation event (workflow, run, node, correlation id). */
  event: EventMessage;
}

/**
 * What a call to the function does (DIB-3290). Assistants served the function
 * through Connector MCP see it on each tool, and a client that uses the
 * marking can run a read-only function without asking. Whether a client
 * asks at all is its own setting.
 *
 * Only what is declared is sent. What is not declared is assumed cautiously:
 * not read-only, destructive, not idempotent, reaching outside the
 * organization. A function that declares nothing is treated exactly as before.
 */
export interface FunctionAnnotations {
  /** The function changes nothing. `destructive` and `idempotent` are then ignored. */
  readOnly?: boolean;
  /** It may delete or overwrite existing data. Declare `false` for a function that only adds or saves. */
  destructive?: boolean;
  /** Calling it again with the same inputs has no further effect. */
  idempotent?: boolean;
  /** It reaches only the organization's own data, nothing outside it (no third-party service, no internet). */
  orgOnly?: boolean;
  /**
   * The person must say yes before each call runs, even when the function is
   * not destructive (DIB-3294): Connector MCP shows a decision card (Run or
   * Cancel) first. A destructive function, and one that declares nothing,
   * gets the card without it.
   */
  confirm?: boolean;
}

/** The declared annotations in wire form, or undefined when none were declared. */
function wireAnnotations(a: FunctionAnnotations | undefined): WireFunctionAnnotations | undefined {
  if (!a) return undefined;
  const out: WireFunctionAnnotations = {};
  if (typeof a.readOnly === 'boolean') out.read_only = a.readOnly;
  if (typeof a.destructive === 'boolean') out.destructive = a.destructive;
  if (typeof a.idempotent === 'boolean') out.idempotent = a.idempotent;
  if (typeof a.orgOnly === 'boolean') out.org_only = a.orgOnly;
  if (typeof a.confirm === 'boolean') out.confirm = a.confirm;
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * WorkerFunction represents a registered function that can be invoked.
 */
export interface WorkerFunction<TInput = unknown, TOutput = unknown> {
  name: string;
  version: string;
  description: string;
  tags: string[];
  inputSchema: ZodTypeAny;
  outputSchema: ZodTypeAny;
  cacheTTLMs: number;
  /** What the function declared about its effect; see FunctionAnnotations. */
  annotations: FunctionAnnotations;
  handler: FunctionHandler<TInput, TOutput> | SimpleFunctionHandler<TInput, TOutput>;
  isSimple: boolean;
  server: string;

  // Methods
  getDefinition(): FunctionDefinition;
  /**
   * Runs the function on a request payload and returns the response payload.
   * Failures throw with the text sdk-go reports after "Function execution
   * failed: ".
   */
  execute(payload: Buffer | null, eventMessage: EventMessage, globalState: GlobalState): Promise<Buffer>;
  setCache(cache: FunctionCache): void;
  setServer(name: string): void;
}

/**
 * Handler type for advanced functions with access to event state and global state.
 * The caller is available through callerFromEvent(event).
 */
export type FunctionHandler<TInput, TOutput> = (
  input: TInput,
  event: EventMessage,
  state: GlobalState
) => TOutput | Promise<TOutput>;

/**
 * Handler type for simple input->output functions.
 */
export type SimpleFunctionHandler<TInput, TOutput> = (
  input: TInput,
  context: InvocationContext
) => TOutput | Promise<TOutput>;

/**
 * Options for creating a new function.
 */
export interface FunctionOptions<TInput, TOutput> {
  name: string;
  version: string;
  description: string;
  input: z.ZodType<TInput>;
  output: z.ZodType<TOutput>;
  handler: FunctionHandler<TInput, TOutput>;
  tags?: string[];
  /** Cache results for this long (ms). 0 (default) disables caching; below 0 uses the server's default TTL. */
  cacheTTLMs?: number;
  /** What a call does; see FunctionAnnotations. */
  annotations?: FunctionAnnotations;
}

/**
 * Options for creating a simple function.
 */
export interface SimpleFunctionOptions<TInput, TOutput> {
  name: string;
  version: string;
  description: string;
  input: z.ZodType<TInput>;
  output: z.ZodType<TOutput>;
  handler: SimpleFunctionHandler<TInput, TOutput>;
  tags?: string[];
  /** What a call does; see FunctionAnnotations. */
  annotations?: FunctionAnnotations;
}

/** An error whose message is already in sdk-go's wording. */
class ExecutionError extends Error {}

const NEVER_ABORTS = new AbortController().signal;

/**
 * JSON for handler output, with the types Zod allows but JSON lacks encoded
 * the way their published Go types are: bigint as a number, Set as an array,
 * Map as an object. (Date already encodes as an RFC 3339 string.)
 */
function encodeOutput(_key: string, value: unknown): unknown {
  if (typeof value === 'bigint') return Number(value);
  if (value instanceof Set) return Array.from(value);
  if (value instanceof Map) return Object.fromEntries(value);
  return value;
}

function describeZodError(err: z.ZodError): string {
  return err.issues.map((i) => (i.path.length ? `${i.path.map(String).join('.')}: ${i.message}` : i.message)).join('; ');
}

/**
 * Internal function implementation.
 */
class WorkerFunctionImpl<TInput, TOutput> implements WorkerFunction<TInput, TOutput> {
  name: string;
  version: string;
  description: string;
  tags: string[];
  inputSchema: ZodTypeAny;
  outputSchema: ZodTypeAny;
  cacheTTLMs: number;
  annotations: FunctionAnnotations;
  handler: FunctionHandler<TInput, TOutput> | SimpleFunctionHandler<TInput, TOutput>;
  isSimple: boolean;
  server: string = '';

  private cache: FunctionCache | null = null;
  private inputJsonSchema: string;
  private outputJsonSchema: string;

  constructor(
    name: string,
    version: string,
    description: string,
    inputSchema: z.ZodType<TInput>,
    outputSchema: z.ZodType<TOutput>,
    handler: FunctionHandler<TInput, TOutput> | SimpleFunctionHandler<TInput, TOutput>,
    tags: string[],
    cacheTTLMs: number,
    isSimple: boolean,
    annotations: FunctionAnnotations = {}
  ) {
    assertZod4(inputSchema, `the input of function "${name}"`);
    assertZod4(outputSchema, `the output of function "${name}"`);
    limitIssues(inputSchema);
    limitIssues(outputSchema);
    this.name = name;
    this.version = version;
    this.description = description;
    this.inputSchema = inputSchema;
    this.outputSchema = outputSchema;
    this.handler = handler;
    this.tags = tags;
    this.cacheTTLMs = cacheTTLMs;
    this.isSimple = isSimple;
    this.annotations = { ...annotations };

    // Generate flattened type schemas matching the Go SDK format
    this.inputJsonSchema = zodToSchemaString(inputSchema, 'input');
    this.outputJsonSchema = zodToSchemaString(outputSchema, 'output');
  }

  setCache(cache: FunctionCache): void {
    this.cache = cache;
  }

  setServer(name: string): void {
    this.server = name;
  }

  getDefinition(): FunctionDefinition {
    const definition: FunctionDefinition = {
      name: this.name,
      description: this.description,
      version: this.version,
      inputs_type: this.inputJsonSchema,
      outputs_type: this.outputJsonSchema,
      server: this.server,
      tags: this.tags,
    };
    // Left off entirely when nothing was declared, as sdk-go does.
    const annotations = wireAnnotations(this.annotations);
    if (annotations) definition.annotations = annotations;
    return definition;
  }

  async execute(payload: Buffer | null, eventMessage: EventMessage, globalState: GlobalState): Promise<Buffer> {
    const raw = payload ?? Buffer.alloc(0);
    const caching = this.cache !== null && this.cacheTTLMs !== 0;
    const cacheKey = caching ? generateHash(raw, this.name, this.version) : 0n;

    if (caching) {
      // A cache that cannot answer is a miss, as in sdk-go.
      const cached = await this.cache!.get(cacheKey).catch((err) => {
        log.warn(`Cache lookup failed [${this.name}:${this.version}]: ${(err as Error).message}`);
        return null;
      });
      if (cached && cached.length > 0) {
        // Like sdk-go, a cached value must decode as the output type.
        let valid = false;
        try {
          valid = this.outputSchema.safeParse(coerceToSchema(JSON.parse(cached.toString('utf8')), this.outputSchema)).success;
        } catch {
          valid = false;
        }
        if (!valid) throw new ExecutionError('failed to unmarshal cached result');
        log.debug(`Cache HIT [${this.name}:${this.version}] Key: ${cacheKey}`);
        return cached;
      }
      log.debug(`Cache MISS [${this.name}:${this.version}] Key: ${cacheKey}`);
    }

    let input: TInput;
    try {
      const parsed = this.inputSchema.safeParse(coerceToSchema(JSON.parse(raw.toString('utf8')), this.inputSchema));
      if (!parsed.success) throw new Error(describeZodError(parsed.error));
      input = parsed.data as TInput;
    } catch (err) {
      throw new ExecutionError(`failed to unmarshal input: ${(err as Error).message}`);
    }

    let output: unknown;
    try {
      if (typeof this.handler !== 'function') {
        // A wiring mistake from untyped callers: name the function instead of a TypeError.
        throw new Error(`function "${this.name}" (version ${this.version}) was registered without a handler`);
      }
      if (this.isSimple) {
        const context: InvocationContext = { caller: callerFromEvent(eventMessage), signal: NEVER_ABORTS, event: eventMessage };
        output = await (this.handler as SimpleFunctionHandler<TInput, TOutput>)(input, context);
      } else {
        output = await (this.handler as FunctionHandler<TInput, TOutput>)(input, eventMessage, globalState);
      }
      // What leaves the worker is what the output schema says, as Go's
      // json.Marshal of the output struct would be.
      const checked = this.outputSchema.safeParse(output);
      if (!checked.success) throw new Error(`output does not match the output schema: ${describeZodError(checked.error)}`);
      output = checked.data;
    } catch (err) {
      throw new ExecutionError(`handler error: ${err instanceof Error ? err.message : String(err)}`);
    }

    let result: Buffer;
    try {
      result = Buffer.from(JSON.stringify(output, encodeOutput) ?? 'null');
    } catch (err) {
      throw new ExecutionError(`failed to marshal output: ${(err as Error).message}`);
    }

    if (caching) {
      try {
        if (this.cacheTTLMs > 0) await this.cache!.setWithTTL(cacheKey, result, this.cacheTTLMs);
        else await this.cache!.set(cacheKey, result);
        log.debug(`Cache STORE [${this.name}:${this.version}] Key: ${cacheKey}`);
      } catch (err) {
        // Failing to cache must not fail a call that succeeded.
        log.warn(`Cache store failed [${this.name}:${this.version}]: ${(err as Error).message}`);
      }
    }
    return result;
  }
}

/**
 * Create a new function with full access to event state and global state.
 */
export function newFunction<TInput, TOutput>(
  options: FunctionOptions<TInput, TOutput>
): WorkerFunction<TInput, TOutput> {
  return new WorkerFunctionImpl(
    options.name,
    options.version,
    options.description,
    options.input,
    options.output,
    options.handler,
    options.tags ?? [],
    options.cacheTTLMs ?? 0,
    false,
    options.annotations
  );
}

/**
 * Create a simple function that only handles input->output transformation.
 * The handler also receives the invocation context: the verified caller and
 * a cancellation signal.
 */
export function newSimpleFunction<TInput, TOutput>(
  options: SimpleFunctionOptions<TInput, TOutput>
): WorkerFunction<TInput, TOutput> {
  return new WorkerFunctionImpl(
    options.name,
    options.version,
    options.description,
    options.input,
    options.output,
    options.handler,
    options.tags ?? [],
    0, // Simple functions don't support caching by default
    true,
    options.annotations
  );
}

// Re-export z from zod for convenience
export { z } from 'zod';
