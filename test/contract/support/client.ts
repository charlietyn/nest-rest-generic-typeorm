import type { AddressInfo } from 'node:net';
import type { DataSource } from 'typeorm';
import { TypeOrmAdapter } from '../../../src/adapter/typeorm-adapter';
import type { CoreRuntimeOptions } from '../../../src/core/index';
import { serveCatalog } from '../../core/support/app';
import type { CatalogApp } from '../../core/support/app';
import { catalogModels } from '../../core/support/catalog';
import { queryString } from '../../core/support/client';
import type { Json } from '../../core/support/client';
import { openCatalog, seedCatalog, testDialect } from './database';
import type { TestDialect } from './entities';
import { StatementLog } from './statements';

export interface DatabaseClient extends CatalogApp<TypeOrmAdapter> {
  dialect: TestDialect;
  main: DataSource;
  aux: DataSource;
  log: StatementLog;
  send(method: string, path: string, options?: { query?: Record<string, unknown>; body?: unknown }): Promise<{ status: number; body: Json }>;
  reset(): Promise<void>;
  close(): Promise<void>;
}

/** The contract's application on the engine of `RGC_TEST_DB`, over HTTP. */
export async function startDatabaseClient(suffix: string, options: Partial<CoreRuntimeOptions> = {}): Promise<DatabaseClient> {
  const dialect = testDialect();
  const log = new StatementLog();
  const [main, aux] = await openCatalog(dialect, suffix, log);
  if (!main || !aux) throw new Error('The catalog needs two connections.');
  const adapter = new TypeOrmAdapter([main, aux]);
  const catalog = await serveCatalog({ ...options, adapter });
  await catalog.app.listen(0, '127.0.0.1');
  const { port } = catalog.app.getHttpServer().address() as AddressInfo;
  return {
    ...catalog,
    dialect,
    main,
    aux,
    log,
    async send(method, path, { query, body } = {}) {
      const search = queryString(query);
      const response = await fetch(`http://127.0.0.1:${port}/admin${path}${search ? `?${search}` : ''}`, {
        method,
        headers: { authorization: 'Bearer user-1', ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return { status: response.status, body: await response.json() };
    },
    async reset() {
      await seedCatalog([main, aux]);
      await catalog.runtime.cache.invalidate(catalogModels.map(({ ref }) => adapter.metadata.describe(ref)));
    },
    async close() {
      await catalog.app.close();
      await Promise.all([main.destroy(), aux.destroy()]);
    },
  };
}
