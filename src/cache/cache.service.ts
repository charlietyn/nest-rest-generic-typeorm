import type { CacheStore } from '../core/index';

/** A store of the application's own. Its methods may be asynchronous or not. */
export interface RgcCacheStore {
  get(key: string): unknown;
  /** `ttlSeconds` 0 means no expiry. */
  set(key: string, value: unknown, ttlSeconds: number): unknown;
}

/** The store the services share, injectable by class. Entries and versions are the core's concern. */
export class RgcCacheService implements CacheStore {
  constructor(private readonly store: RgcCacheStore) {}

  async get(key: string): Promise<unknown> {
    return this.store.get(key);
  }

  async set(key: string, value: unknown, ttlSeconds: number): Promise<void> {
    await this.store.set(key, value, ttlSeconds);
  }
}
