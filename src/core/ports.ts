import type { FilterNode, OrderTerm } from './ast.js';
import type { AggregateFunction, ModelDefinition, ModelRef, RelationDefinition } from './metadata.js';
import type { Row } from './values.js';

export type Dialect = 'postgres' | 'mysql' | 'mariadb' | 'mssql' | 'sqlite' | 'mongodb';

export interface ConnectionInfo {
  readonly name: string;
  readonly dialect: Dialect;
  /** Bound parameters one statement accepts; caps the key sets the core sends. */
  readonly maxParameters?: number;
}

/** The connections the adapter can reach. Unknown names must throw CoreConfigurationError. */
export interface ConnectionRegistry {
  describe(connection: string): ConnectionInfo;
}

export interface MetadataPort {
  /** Cached and synchronous; may be called for every request. Build it with `defineModel`. */
  describe(ref: ModelRef): ModelDefinition;
}

export interface ColumnSelection {
  readonly column: string;
  readonly path?: readonly string[];
  /** Key of the value in the returned row. */
  readonly as: string;
}

/** Correlated aggregate over a relation, returned under `alias` in every row. */
export interface RelationMetric {
  readonly alias: string;
  readonly function: AggregateFunction;
  /** `*` only with `count`. */
  readonly column: string;
  readonly relation: RelationDefinition;
  readonly where: FilterNode | null;
}

export interface ReadPlan {
  readonly model: ModelDefinition;
  readonly columns: readonly ColumnSelection[];
  readonly where: FilterNode | null;
  readonly order: readonly OrderTerm[];
  readonly metrics?: readonly RelationMetric[];
  readonly distinct?: boolean;
  readonly limit?: number;
  readonly offset?: number;
}

export interface GlobalMetric {
  readonly alias: string;
  readonly function: AggregateFunction;
  readonly column: string;
}

/** Reads. Every plan is complete: no implicit scopes, hidden filters or relations are added. */
export interface ReadPort {
  find(plan: ReadPlan, tx?: TransactionHandle): Promise<Row[]>;
  count(model: ModelDefinition, where: FilterNode | null, tx?: TransactionHandle): Promise<number>;
  aggregate(
    model: ModelDefinition,
    metrics: readonly GlobalMetric[],
    where: FilterNode | null,
    tx?: TransactionHandle,
  ): Promise<Row>;
}

/**
 * Writes. Rows are returned complete, as stored. A `key` holds every column of
 * `model.keyColumns`, so it always names exactly one row; the core has already
 * checked that it exists.
 */
export interface WritePort {
  insert(model: ModelDefinition, values: Row, tx: TransactionHandle): Promise<Row>;
  update(model: ModelDefinition, key: Row, values: Row, tx: TransactionHandle): Promise<Row>;
  /** Sets the soft-delete column. Only called for soft-deletable models. */
  softDelete(model: ModelDefinition, keys: readonly Row[], tx: TransactionHandle): Promise<number>;
  /** Clears the soft-delete column. */
  restore(model: ModelDefinition, key: Row, tx: TransactionHandle): Promise<Row>;
  /** Physical deletion, whatever the model's soft-delete setting. */
  delete(model: ModelDefinition, keys: readonly Row[], tx: TransactionHandle): Promise<number>;
}

export interface PivotLink {
  readonly parentKey: unknown;
  readonly relatedKey: unknown;
  /** Pivot columns: both keys plus `relation.pivot.columns`. */
  readonly pivot: Row;
}

export interface PivotEntry {
  readonly id: unknown;
  readonly values: Row;
}

/** Pivot access. All methods run on `relation.pivot.connection` and apply `pivot.constraints`. */
export interface PivotPort {
  /** Links by parent keys, related keys or both; at most `limit` rows when given. */
  links(
    relation: RelationDefinition,
    by: { parentKeys?: readonly unknown[]; relatedKeys?: readonly unknown[]; limit?: number },
    tx?: TransactionHandle,
  ): Promise<PivotLink[]>;
  attach(
    relation: RelationDefinition,
    parentKey: unknown,
    entries: readonly PivotEntry[],
    tx: TransactionHandle,
  ): Promise<void>;
  detach(
    relation: RelationDefinition,
    parentKey: unknown,
    relatedKeys: readonly unknown[],
    tx: TransactionHandle,
  ): Promise<number>;
  /** Returns the number of links changed. */
  update(
    relation: RelationDefinition,
    parentKey: unknown,
    relatedKey: unknown,
    values: Row,
    tx: TransactionHandle,
  ): Promise<number>;
}

export interface TransactionHandle {
  readonly connection: string;
  /** The ORM's own transaction object. */
  readonly native: unknown;
  /** Runs after the outermost commit; never on rollback. */
  afterCommit(callback: () => void | Promise<void>): void;
}

export interface TransactionPort {
  /**
   * Runs `work` in one transaction of one connection. `parent` joins an open
   * transaction of the same connection. There is no cross-connection atomicity.
   */
  run<T>(connection: string, work: (tx: TransactionHandle) => Promise<T>, parent?: TransactionHandle): Promise<T>;
}

/**
 * Driver error in neutral terms, without SQL or parameters. `message` and
 * `detail` may quote stored values: they are logged, never sent to a client.
 */
export interface DriverError {
  readonly dialect?: Dialect;
  /** SQLSTATE for PostgreSQL, the vendor code as text for the others. */
  readonly code: string;
  readonly message: string;
  readonly detail?: string;
  readonly column?: string;
}

export interface QueryEvent {
  readonly connection: string;
  readonly operation: string;
  readonly model: string;
  readonly durationMs: number;
  readonly rows?: number;
  readonly failed: boolean;
}

/** Observes each port call. Must not throw; parameter values are never provided. */
export interface QueryInstrumentation {
  onQuery(event: QueryEvent): void;
}

/** Everything an ORM implements. The core imports no ORM and knows nothing else about it. */
export interface OrmAdapter {
  readonly metadata: MetadataPort;
  readonly connections: ConnectionRegistry;
  readonly reads: ReadPort;
  readonly writes: WritePort;
  readonly pivots: PivotPort;
  readonly transactions: TransactionPort;
  /** Recognises the ORM's own error classes; `null` falls back to the core's detection. */
  driverError?(error: unknown): DriverError | null;
}
