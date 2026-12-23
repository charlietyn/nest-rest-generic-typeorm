import type { DataSource, ObjectLiteral, QueryRunner, SelectQueryBuilder } from 'typeorm';
import type {
  FilterNode,
  GlobalMetric,
  ModelDefinition,
  ReadPlan,
  ReadPort,
  Row,
  TransactionHandle,
} from '../core/index';
import type { TableColumn } from './columns';
import type { TypeOrmConnections } from './connections';
import { sqlDialect } from './dialects';
import type { TypeOrmMetadata } from './metadata';
import { SqlCompiler } from './sql-compiler';
import type { Source } from './sql-compiler';
import { hydrated } from './values';

/** The runner of an open transaction, which must belong to the connection it is used on. */
export function runnerOf(tx: TransactionHandle | undefined, connection: string): QueryRunner | undefined {
  if (!tx) return undefined;
  if (tx.connection !== connection) {
    throw new Error(`A transaction of '${tx.connection}' cannot be used on connection '${connection}'.`);
  }
  return tx.native as QueryRunner;
}

interface Statement {
  readonly dataSource: DataSource;
  readonly query: SelectQueryBuilder<ObjectLiteral>;
  readonly sql: SqlCompiler;
  readonly source: Source;
}

/** Reads with TypeORM's query builder. Rows are plain objects: no entity, identity map or lazy relation. */
export class TypeOrmReads implements ReadPort {
  constructor(
    private readonly connections: TypeOrmConnections,
    private readonly metadata: TypeOrmMetadata,
  ) {}

  async find(plan: ReadPlan, tx?: TransactionHandle): Promise<Row[]> {
    const { dataSource, query, sql, source } = this.select(plan.model, plan.where, tx);
    // The names of the output may come from the request: the statement uses its own.
    const outputs: { as: string; column: TableColumn | null }[] = [];
    const add = (expression: string, as: string, column: TableColumn | null): void => {
      query.addSelect(expression, `c${outputs.length}`);
      outputs.push({ as, column });
    };
    for (const { column, path, as } of plan.columns) {
      add(sql.selected(source, column, path), as, path ? null : source.table.column(column));
    }
    const metrics = new Map<string, string>();
    for (const metric of plan.metrics ?? []) {
      const { value, output } = sql.metric(source, metric);
      metrics.set(metric.alias, value);
      add(output, metric.alias, null);
    }
    for (const term of plan.order) query.addOrderBy(sql.order(source, term, metrics), term.direction === 'asc' ? 'ASC' : 'DESC');
    if (plan.distinct) query.distinct(true);
    if (plan.limit !== undefined) query.limit(plan.limit);
    if (plan.offset) query.offset(plan.offset);
    const rows = await query.getRawMany<Row>();
    return rows.map((row) =>
      Object.fromEntries(
        outputs.map(({ as, column }, index) => {
          const value = row[`c${index}`] ?? null;
          return [as, column ? hydrated(value, column, dataSource.driver) : value];
        }),
      ),
    );
  }

  async count(model: ModelDefinition, where: FilterNode | null, tx?: TransactionHandle): Promise<number> {
    const { query } = this.select(model, where, tx);
    const row = await query.addSelect('COUNT(*)', 'c0').getRawOne<{ c0: string | number }>();
    return Number(row?.c0 ?? 0);
  }

  async aggregate(
    model: ModelDefinition,
    metrics: readonly GlobalMetric[],
    where: FilterNode | null,
    tx?: TransactionHandle,
  ): Promise<Row> {
    const { query, sql, source } = this.select(model, where, tx);
    metrics.forEach((metric, index) => {
      const { value, output } = sql.aggregate(source, metric.function, metric.column);
      query.addSelect(output(value), `c${index}`);
    });
    const row = await query.getRawOne<Row>();
    return Object.fromEntries(metrics.map(({ alias }, index) => [alias, row?.[`c${index}`] ?? null]));
  }

  private select(model: ModelDefinition, where: FilterNode | null, tx?: TransactionHandle): Statement {
    const dataSource = this.connections.get(model.connection);
    const query = dataSource.createQueryBuilder(runnerOf(tx, model.connection)).select().withDeleted();
    const sql = new SqlCompiler(query, this.metadata, sqlDialect(this.connections.describe(model.connection).dialect));
    const source = sql.source(model);
    const from = query.from(source.table.target, source.alias ?? '');
    if (where) from.where(sql.filter(source, where));
    return { dataSource, query: from, sql, source };
  }
}
