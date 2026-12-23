import { DataSource } from 'typeorm';
import type { EntityMetadata, EntityTarget, ObjectLiteral } from 'typeorm';
import { CoreConfigurationError } from '../core/index';
import type { ConnectionInfo, ConnectionRegistry, Dialect, ModelRef } from '../core/index';

const DIALECTS: Readonly<Record<string, readonly [Dialect, number]>> = {
  postgres: ['postgres', 65_535],
  mysql: ['mysql', 65_535],
  mariadb: ['mariadb', 65_535],
  mssql: ['mssql', 2_100],
  sqlite: ['sqlite', 32_766],
  'better-sqlite3': ['sqlite', 32_766],
};

export function isSupported(dataSource: DataSource): boolean {
  return DIALECTS[dataSource.options.type] !== undefined;
}

/** Name a data source is registered under: the one given to `TypeOrmModule.forRoot({ name })`. */
export function connectionName(dataSource: DataSource): string {
  return dataSource.name || 'default';
}

/**
 * The data sources of an application by name. A model finds its own through the
 * entities each one declares, or through `@RestModel({ connection })` when several
 * declare it. Clients can neither name nor choose one.
 */
export class TypeOrmConnections implements ConnectionRegistry {
  private readonly sources = new Map<string, DataSource>();

  constructor(dataSources: Iterable<DataSource> = []) {
    for (const dataSource of dataSources) this.register(dataSource);
  }

  register(dataSource: DataSource, name: string = connectionName(dataSource)): void {
    const known = this.sources.get(name);
    if (known && known !== dataSource) {
      throw new CoreConfigurationError(`Two data sources are named '${name}'. Give each one its own name.`);
    }
    const { type } = dataSource.options;
    if (!isSupported(dataSource)) throw new CoreConfigurationError(`Connection '${name}': the '${type}' driver is not supported.`);
    this.sources.set(name, dataSource);
  }

  get(name: string): DataSource {
    const dataSource = this.sources.get(name);
    if (!dataSource) throw new CoreConfigurationError(`Unknown connection '${name}'.`);
    return dataSource;
  }

  describe(name: string): ConnectionInfo {
    const [dialect, maxParameters] = DIALECTS[this.get(name).options.type] ?? [];
    if (!dialect || !maxParameters) throw new CoreConfigurationError(`Connection '${name}' has no SQL dialect.`);
    return { name, dialect, maxParameters };
  }

  /** The one connection that declares an entity. */
  ownerOf(ref: ModelRef, declared?: string): { connection: string; metadata: EntityMetadata } {
    const target = ref as EntityTarget<ObjectLiteral>;
    const label = typeof ref === 'function' ? ref.name : typeof ref === 'string' ? ref : 'the entity';
    const candidates = declared === undefined ? [...this.sources] : [[declared, this.get(declared)] as const];
    const owners = candidates.filter(([, dataSource]) => dataSource.hasMetadata(target));
    const [owner, another] = owners;
    if (!owner) throw new CoreConfigurationError(`No registered data source declares ${label}.`);
    if (another) {
      const names = owners.map(([name]) => `'${name}'`).join(', ');
      throw new CoreConfigurationError(`${label} is declared by ${names}: set its connection with @RestModel({ connection }).`);
    }
    return { connection: owner[0], metadata: owner[1].getMetadata(target) };
  }
}
