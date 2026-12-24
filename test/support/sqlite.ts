import { DataSource } from 'typeorm';
import type { DataSourceOptions, MixedList } from 'typeorm';

/** A database in memory with the tables of the given entities. */
export function openSqlite(entities: MixedList<Function>, options: { name?: string } = {}): Promise<DataSource> {
  const settings = { type: 'sqlite', database: ':memory:', entities, synchronize: true, ...options } as DataSourceOptions;
  return new DataSource(settings).initialize();
}
