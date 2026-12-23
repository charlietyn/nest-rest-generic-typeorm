import type { DataSource } from 'typeorm';
import { detectDriverError } from '../core/index';
import type { DriverError, OrmAdapter } from '../core/index';
import { TypeOrmConnections } from './connections';
import { TypeOrmMetadata } from './metadata';
import { TypeOrmReads } from './reads';
import { TypeOrmTransactions } from './transactions';
import { TypeOrmPivots, TypeOrmWrites } from './writes';

export interface TypeOrmAdapterOptions {
  /** Failures after a commit, when the data is already stored: cache invalidation above all. */
  onBackgroundError?: (error: unknown) => void;
}

/** The core's ports over the TypeORM data sources of an application. */
export class TypeOrmAdapter implements OrmAdapter {
  readonly connections: TypeOrmConnections;
  readonly metadata: TypeOrmMetadata;
  readonly reads: TypeOrmReads;
  readonly writes: TypeOrmWrites;
  readonly pivots: TypeOrmPivots;
  readonly transactions: TypeOrmTransactions;

  constructor(connections: TypeOrmConnections | Iterable<DataSource> = [], options: TypeOrmAdapterOptions = {}) {
    this.connections = connections instanceof TypeOrmConnections ? connections : new TypeOrmConnections(connections);
    this.metadata = new TypeOrmMetadata(this.connections);
    this.reads = new TypeOrmReads(this.connections, this.metadata);
    this.writes = new TypeOrmWrites(this.connections, this.metadata, this.reads);
    this.pivots = new TypeOrmPivots(this.connections, this.metadata);
    this.transactions = new TypeOrmTransactions(this.connections, options.onBackgroundError);
  }

  driverError(error: unknown): DriverError | null {
    return detectDriverError(error);
  }
}
