import { createHash, randomUUID } from 'node:crypto';
import type { CoreConfig } from './config.js';
import type { ModelDefinition } from './metadata.js';
import type { RequestContext } from './request-context.js';

export interface CacheStore {
  get(key: string): Promise<unknown>;
  /** `ttlSeconds` 0 means no expiry. */
  set(key: string, value: unknown, ttlSeconds: number): Promise<void>;
}

/** The part of a `cache-manager` cache the core uses. */
export interface CacheManagerLike {
  get(key: string): Promise<unknown>;
  set(key: string, value: unknown, ttl?: number): Promise<unknown>;
}

/** Store backed by cache-manager; version 5 and later count the TTL in milliseconds. */
export class CacheManagerCacheStore implements CacheStore {
  constructor(
    private readonly cache: CacheManagerLike,
    private readonly unit: 'ms' | 's' = 'ms',
  ) {}

  get(key: string): Promise<unknown> {
    return this.cache.get(key);
  }

  async set(key: string, value: unknown, ttlSeconds: number): Promise<void> {
    await this.cache.set(key, value, this.unit === 'ms' ? ttlSeconds * 1000 : ttlSeconds);
  }
}

/** Bounded in-process store. One process only: use a shared store when running several. */
export class MemoryCacheStore implements CacheStore {
  private readonly entries = new Map<string, { value: unknown; expires: number }>();

  constructor(private readonly maxEntries = 1_000) {}

  get(key: string): Promise<unknown> {
    const entry = this.entries.get(key);
    if (entry && entry.expires !== 0 && entry.expires <= Date.now()) {
      this.entries.delete(key);
      return Promise.resolve(undefined);
    }
    return Promise.resolve(entry?.value);
  }

  set(key: string, value: unknown, ttlSeconds: number): Promise<void> {
    this.entries.delete(key);
    this.entries.set(key, { value, expires: ttlSeconds ? Date.now() + ttlSeconds * 1000 : 0 });
    // Losing a version token is safe: a new one is issued and old entries become unreachable.
    for (const oldest of this.entries.keys()) {
      if (this.entries.size <= this.maxEntries) break;
      this.entries.delete(oldest);
    }
    return Promise.resolve();
  }
}

/** Per-resource overrides of the global cache settings. */
export interface CacheOptions {
  enabled?: boolean;
  ttl?: number;
  methods?: readonly string[];
}

export type CacheOperation = 'list_all' | 'get_one';

/**
 * Read-through cache. An entry belongs to one identity, tenant, channel,
 * connection and set of varying headers; it dies when the version of any model
 * it was built from changes. A store failure never breaks the request.
 */
export class ReadCache {
  constructor(
    private readonly store: CacheStore,
    private readonly config: CoreConfig['cache'],
    private readonly onError: (error: unknown) => void = () => undefined,
  ) {}

  uses(operation: CacheOperation, options: CacheOptions, params: Readonly<Record<string, unknown>>): boolean {
    if (options.enabled === false || params['cache'] === false) return false;
    if (options.enabled === undefined && !this.config.enabled) return false;
    const methods = options.methods?.length ? options.methods : this.config.cacheableMethods;
    return methods.includes(operation);
  }

  async remember<T>(
    operation: CacheOperation,
    models: readonly ModelDefinition[],
    params: Readonly<Record<string, unknown>>,
    request: RequestContext,
    options: CacheOptions,
    read: () => Promise<T>,
  ): Promise<T> {
    // Without a recognisable identity two callers could share an entry.
    if (request.user !== null && request.userId === null) return read();
    let key: string;
    try {
      key = await this.key(operation, models, params, request);
      const cached = await this.store.get(key);
      if (cached !== undefined && cached !== null) return cached as T;
    } catch (error) {
      this.onError(error);
      return read();
    }
    const value = await read();
    try {
      await this.store.set(key, value, this.ttl(operation, options, params));
    } catch (error) {
      this.onError(error);
    }
    return value;
  }

  /** `models`: the resource first, then every model the answer reads from. */
  async key(
    operation: CacheOperation,
    models: readonly ModelDefinition[],
    params: Readonly<Record<string, unknown>>,
    request: RequestContext,
  ): Promise<string> {
    const versions: Record<string, unknown> = {};
    for (const model of models) versions[modelId(model)] = await this.version(model);
    const fingerprint = {
      operation,
      model: models[0] && modelId(models[0]),
      route: request.route,
      url: request.url,
      method: request.method,
      query: request.query,
      headers: this.config.varyHeaders.map((header) => [header, request.headers[header.toLowerCase()] ?? null]),
      user: request.userId,
      tenant: request.tenant,
      channel: request.channel,
      params,
      versions,
    };
    return `${this.config.prefix}:${createHash('sha256').update(JSON.stringify(fingerprint, stableValue)).digest('hex')}`;
  }

  /** Call it after commit: before, another request could cache the old rows under the new version. */
  async invalidate(models: readonly ModelDefinition[]): Promise<void> {
    for (const model of models) {
      try {
        await this.store.set(this.versionKey(model), randomUUID(), 0);
      } catch (error) {
        this.onError(error);
      }
    }
  }

  /** A random token, not a counter: concurrent writers cannot produce the same version twice. */
  private async version(model: ModelDefinition): Promise<unknown> {
    const key = this.versionKey(model);
    const current = await this.store.get(key);
    if (current !== undefined && current !== null) return current;
    const issued = randomUUID();
    await this.store.set(key, issued, 0);
    return issued;
  }

  private versionKey(model: ModelDefinition): string {
    return `${this.config.prefix}:version:${modelId(model)}`;
  }

  private ttl(operation: CacheOperation, options: CacheOptions, params: Readonly<Record<string, unknown>>): number {
    const requested = params['cache_ttl'];
    if (typeof requested === 'number' && Number.isFinite(requested) && requested > 0) return requested;
    return options.ttl ?? this.config.ttlByMethod[operation] ?? this.config.ttl;
  }
}

const modelId = (model: ModelDefinition): string => `${model.connection}:${model.name}`;

const stableValue = (_key: string, value: unknown): unknown => (typeof value === 'bigint' ? value.toString() : value);
