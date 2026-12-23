import type { AddressInfo } from 'node:net';
import { createCatalogApp } from './app.js';
import type { CatalogApp, CatalogAppOptions } from './app.js';
import { catalogModels, seedCatalog } from './catalog.js';

export interface Answer {
  status: number;
  headers: Headers;
  bytes: Buffer;
  /** Decoded JSON, or the text itself. */
  body: Json;
}

// Tests read arbitrary paths of a JSON answer.
export type Json = any;

export interface SendOptions {
  query?: Record<string, unknown>;
  body?: unknown;
  /** Id of the caller; `null` sends no credentials. */
  user?: number | null;
}

export interface Client extends CatalogApp {
  baseUrl: string;
  send(method: string, path: string, options?: SendOptions): Promise<Answer>;
  reset(): Promise<void>;
  close(): Promise<void>;
}

const encode = (value: unknown): string => (typeof value === 'object' && value !== null ? JSON.stringify(value) : String(value));

export function queryString(query: Record<string, unknown> = {}): string {
  return new URLSearchParams(Object.entries(query).map(([name, value]) => [name, encode(value)])).toString();
}

/** The contract's application listening on a real port of the loopback interface. */
export async function startClient(options: CatalogAppOptions = {}): Promise<Client> {
  const catalog = await createCatalogApp(options);
  await catalog.app.listen(0, '127.0.0.1');
  const { port } = catalog.app.getHttpServer().address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;
  return {
    ...catalog,
    baseUrl,
    async send(method, path, { query, body, user = 1 } = {}) {
      const search = queryString(query);
      const response = await fetch(`${baseUrl}/admin${path}${search ? `?${search}` : ''}`, {
        method,
        headers: {
          accept: 'application/json',
          ...(user === null ? {} : { authorization: `Bearer user-${user}` }),
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const bytes = Buffer.from(await response.arrayBuffer());
      const content = bytes.toString('utf8');
      let decoded: unknown = content;
      if (response.headers.get('content-type')?.includes('json')) decoded = JSON.parse(content);
      return { status: response.status, headers: response.headers, bytes, body: decoded };
    },
    async reset() {
      seedCatalog(catalog.adapter);
      catalog.adapter.calls.length = 0;
      catalog.logs.length = 0;
      catalog.validator.seen.length = 0;
      await catalog.runtime.cache.invalidate(catalogModels.map(({ ref }) => catalog.adapter.metadata.describe(ref)));
    },
    close: () => catalog.app.close(),
  };
}
