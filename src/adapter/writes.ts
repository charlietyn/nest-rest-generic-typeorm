import type { EntityMetadata, ObjectLiteral, QueryRunner } from 'typeorm';
import { keyOfRow, recordsWith } from '../core/index';
import { chunk } from '../core/values';
import type {
  FilterNode,
  ModelDefinition,
  PivotEntry,
  PivotLink,
  PivotPort,
  ReadPort,
  RelationDefinition,
  Row,
  TransactionHandle,
  WritePort,
} from '../core/index';
import { contractName } from './columns';
import type { TypeOrmConnections } from './connections';
import { sqlDialect } from './dialects';
import type { SqlDialect } from './dialects';
import type { Table, TypeOrmMetadata } from './metadata';
import { runnerOf } from './reads';
import { SqlCompiler } from './sql-compiler';
import { hydrated, now, stored } from './values';

/** Rows per statement: under every engine's limit of parameters. */
const BATCH = 200;

/** What insert, update and delete builders share. */
interface Conditional {
  where(condition: string): { execute(): Promise<{ affected?: number | null }> };
}
type Condition = (sql: SqlCompiler) => string;

/** INSERT, UPDATE and DELETE through TypeORM's builders, so subscribers and listeners still run. */
class Statements {
  constructor(private readonly connections: TypeOrmConnections, private readonly metadata: TypeOrmMetadata) {}

  dialect(connection: string): SqlDialect {
    return sqlDialect(this.connections.describe(connection).dialect);
  }

  /** Inserts rows with the same columns and returns the key the database generated for a single one. */
  async insert(connection: string, table: Table, rows: readonly Row[], tx: TransactionHandle): Promise<Row> {
    const runner = this.runner(tx, connection);
    const query = runner.manager.createQueryBuilder().insert().updateEntity(false);
    const sql = new SqlCompiler(query, this.metadata, this.dialect(connection));
    const values = rows.map((row) => this.values(table, row, sql, connection, () => entityOf(table, runner)));
    const into = table.metadata
      ? query.into(table.target)
      : query.into(table.target, Object.keys(rows[0] ?? {}).map((name) => table.column(name).databaseName));
    const { metadata } = table;
    const returns = metadata !== undefined && rows.length === 1 && runner.connection.driver.isReturningSqlSupported('insert');
    if (returns) query.returning(metadata.primaryColumns.map((column) => column.propertyPath));
    const { raw } = (await into.values(values).execute()) as { raw: unknown };
    const [entity] = values;
    if (!metadata || rows.length !== 1 || !entity) return {};
    const generated = runner.connection.driver.createGeneratedMap(metadata, Array.isArray(raw) ? raw[0] : raw, 0, 1) ?? {};
    const local = (query.expressionMap.locallyGenerated as Record<number, ObjectLiteral | undefined>)[0] ?? {};
    return Object.fromEntries(
      metadata.primaryColumns.map((column) => [
        contractName(column),
        [generated, local, entity].map((candidate) => column.getEntityValue(candidate) as unknown).find((value) => (value ?? null) !== null),
      ]),
    );
  }

  async update(connection: string, table: Table, row: Row, where: Condition, tx: TransactionHandle): Promise<number> {
    const query = this.runner(tx, connection).manager.createQueryBuilder().update(table.target).updateEntity(false);
    const sql = new SqlCompiler(query, this.metadata, this.dialect(connection));
    return affected(query.set(this.values(table, row, sql, connection, () => ({})) as never), where(sql));
  }

  async delete(connection: string, table: Table, where: Condition, tx: TransactionHandle): Promise<number> {
    const query = this.runner(tx, connection).manager.createQueryBuilder().delete().from(table.target);
    return affected(query, where(new SqlCompiler(query, this.metadata, this.dialect(connection))));
  }

  /** Date columns TypeORM manages: it would use the clock and zone of the database. */
  touched(table: Table, operation: 'create' | 'update'): Row {
    const { createDateColumn, updateDateColumn } = table.metadata ?? ({} as Partial<EntityMetadata>);
    const columns = operation === 'create' ? [createDateColumn, updateDateColumn] : [updateDateColumn];
    return Object.fromEntries(columns.filter((column) => column !== undefined).map((column) => [contractName(column), now()]));
  }

  private runner(tx: TransactionHandle, connection: string): QueryRunner {
    const runner = runnerOf(tx, connection);
    if (!runner) throw new Error('A write needs a transaction.');
    return runner;
  }

  private values(table: Table, row: Row, sql: SqlCompiler, connection: string, create: () => ObjectLiteral): ObjectLiteral {
    const { name } = this.dialect(connection);
    const entity = create();
    for (const [key, value] of Object.entries(row)) {
      const column = table.column(key);
      const result = stored(value, column, name);
      const placeholder = 'bound' in result ? sql.bind(result.bound) : '';
      const content: unknown = 'bound' in result ? () => placeholder : result.native;
      if (column.metadata) {
        // A foreign key without a property is written inside its relation, which a class field leaves undefined.
        const { isVirtual, propertyName } = column.metadata;
        if (isVirtual && propertyName in entity) entity[propertyName] ??= {};
        column.metadata.setEntityValue(entity, content);
      }
      else entity[column.databaseName] = content;
    }
    return entity;
  }
}

/** An instance of the entity, which is what its own `@BeforeInsert` methods run on. */
function entityOf(table: Table, runner: QueryRunner): ObjectLiteral {
  return table.metadata && typeof table.metadata.target === 'function' ? (table.metadata.create(runner) as ObjectLiteral) : {};
}

async function affected(query: Conditional, condition: string): Promise<number> {
  return (await query.where(condition).execute()).affected ?? 0;
}

export class TypeOrmWrites implements WritePort {
  private readonly statements: Statements;

  constructor(
    connections: TypeOrmConnections,
    private readonly metadata: TypeOrmMetadata,
    private readonly reads: ReadPort,
  ) {
    this.statements = new Statements(connections, metadata);
  }

  async insert(model: ModelDefinition, values: Row, tx: TransactionHandle): Promise<Row> {
    const table = this.metadata.tableOf(model);
    const row = { ...this.statements.touched(table, 'create'), ...values };
    return this.read(model, await this.statements.insert(model.connection, table, [row], tx), tx);
  }

  async update(model: ModelDefinition, key: Row, values: Row, tx: TransactionHandle): Promise<Row> {
    await this.change(model, [key], values, tx);
    // The key itself may be among the changes.
    return this.read(model, { ...key, ...keyOfRow(model, { ...key, ...values }) }, tx);
  }

  async softDelete(model: ModelDefinition, keys: readonly Row[], tx: TransactionHandle): Promise<number> {
    return this.change(model, keys, { [deletionColumn(model)]: now() }, tx);
  }

  async restore(model: ModelDefinition, key: Row, tx: TransactionHandle): Promise<Row> {
    await this.change(model, [key], { [deletionColumn(model)]: null }, tx);
    return this.read(model, key, tx);
  }

  async delete(model: ModelDefinition, keys: readonly Row[], tx: TransactionHandle): Promise<number> {
    const table = this.metadata.tableOf(model);
    let total = 0;
    for (const batch of chunk(keys, BATCH)) {
      total += await this.statements.delete(model.connection, table, this.withKeys(model, table, batch), tx);
    }
    return total;
  }

  private async change(model: ModelDefinition, keys: readonly Row[], values: Row, tx: TransactionHandle): Promise<number> {
    const table = this.metadata.tableOf(model);
    const row = { ...this.statements.touched(table, 'update'), ...values };
    let total = 0;
    for (const batch of chunk(keys, BATCH)) {
      total += await this.statements.update(model.connection, table, row, this.withKeys(model, table, batch), tx);
    }
    return total;
  }

  private withKeys(model: ModelDefinition, table: Table, keys: readonly Row[]): Condition {
    const node = keyFilter(model, keys);
    return (sql) => sql.filter({ model, table, alias: null }, node);
  }

  private async read(model: ModelDefinition, key: Row, tx: TransactionHandle): Promise<Row> {
    const columns = model.columns.map(({ name }) => ({ column: name, as: name }));
    const [row] = await this.reads.find({ model, columns, where: keyFilter(model, [key]), order: [] }, tx);
    if (!row) throw new Error(`The stored ${model.name} could not be read back.`);
    return row;
  }
}

function deletionColumn(model: ModelDefinition): string {
  if (model.softDeleteColumn === undefined) throw new Error(`${model.name} is not soft-deletable.`);
  return model.softDeleteColumn;
}

/** An incomplete key would address several rows: it is an error, never a wider filter. */
function keyFilter(model: ModelDefinition, keys: readonly Row[]): FilterNode {
  for (const key of keys) {
    const missing = model.keyColumns.filter((column) => (key[column] ?? null) === null);
    if (missing.length) throw new Error(`${model.name}: incomplete key, ${missing.join(', ')} missing.`);
  }
  return recordsWith(model, keys) ?? { kind: 'constant', value: false };
}

export class TypeOrmPivots implements PivotPort {
  private readonly statements: Statements;

  constructor(
    private readonly connections: TypeOrmConnections,
    private readonly metadata: TypeOrmMetadata,
  ) {
    this.statements = new Statements(connections, metadata);
  }

  async links(
    relation: RelationDefinition,
    by: { parentKeys?: readonly unknown[]; relatedKeys?: readonly unknown[]; limit?: number },
    tx?: TransactionHandle,
  ): Promise<PivotLink[]> {
    const { pivot, table } = this.metadata.pivotOf(relation);
    const dataSource = this.connections.get(pivot.connection);
    const query = dataSource.createQueryBuilder(runnerOf(tx, pivot.connection)).select().withDeleted();
    const sql = new SqlCompiler(query, this.metadata, this.statements.dialect(pivot.connection));
    const alias = sql.nextAlias();
    const from = query.from(table.target, alias);
    from.where(this.scope(relation, by.parentKeys, by.relatedKeys, alias)(sql));
    const names = [...new Set([pivot.parentKey, pivot.relatedKey, ...pivot.columns])];
    names.forEach((name, index) => {
      const column = table.column(name);
      from.addSelect(sql.output(sql.identifier(alias, column), column), `c${index}`);
    });
    if (by.limit !== undefined) from.limit(by.limit);
    const rows = await from.getRawMany<Row>();
    return rows.map((row) => {
      const values = Object.fromEntries(
        names.map((name, index) => [name, hydrated(row[`c${index}`], table.column(name), dataSource.driver)]),
      );
      return { parentKey: values[pivot.parentKey], relatedKey: values[pivot.relatedKey], pivot: values };
    });
  }

  async attach(relation: RelationDefinition, parentKey: unknown, entries: readonly PivotEntry[], tx: TransactionHandle): Promise<void> {
    const { pivot, table } = this.metadata.pivotOf(relation);
    const groups = new Map<string, Row[]>();
    for (const { id, values } of entries) {
      const row = {
        ...this.statements.touched(table, 'create'),
        ...pivot.constraints,
        ...values,
        [pivot.parentKey]: parentKey,
        [pivot.relatedKey]: id,
      };
      // One statement needs the same columns in every row; the others keep the database's default.
      const shape = Object.keys(row).sort().join('\n');
      groups.set(shape, [...(groups.get(shape) ?? []), row]);
    }
    for (const rows of groups.values()) {
      for (const batch of chunk(rows, BATCH)) await this.statements.insert(pivot.connection, table, batch, tx);
    }
  }

  async detach(
    relation: RelationDefinition,
    parentKey: unknown,
    relatedKeys: readonly unknown[],
    tx: TransactionHandle,
  ): Promise<number> {
    const { pivot, table } = this.metadata.pivotOf(relation);
    let total = 0;
    for (const batch of chunk(relatedKeys, BATCH)) {
      total += await this.statements.delete(pivot.connection, table, this.scope(relation, [parentKey], batch), tx);
    }
    return total;
  }

  update(relation: RelationDefinition, parentKey: unknown, relatedKey: unknown, values: Row, tx: TransactionHandle): Promise<number> {
    const { pivot, table } = this.metadata.pivotOf(relation);
    const row = { ...this.statements.touched(table, 'update'), ...values };
    return this.statements.update(pivot.connection, table, row, this.scope(relation, [parentKey], [relatedKey]), tx);
  }

  private scope(
    relation: RelationDefinition,
    parentKeys: readonly unknown[] | undefined,
    relatedKeys: readonly unknown[] | undefined,
    alias: string | null = null,
  ): Condition {
    const { pivot, table } = this.metadata.pivotOf(relation);
    return (sql) =>
      [
        ...(parentKeys ? [sql.keys(alias, table.column(pivot.parentKey), parentKeys)] : []),
        ...(relatedKeys ? [sql.keys(alias, table.column(pivot.relatedKey), relatedKeys)] : []),
        ...Object.entries(pivot.constraints ?? {}).map(([name, value]) => sql.keys(alias, table.column(name), [value])),
      ].join(' AND ') || '1=1';
  }
}
