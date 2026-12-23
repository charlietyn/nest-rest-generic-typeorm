import type {
  ConnectionInfo,
  ConnectionRegistry,
  MetadataPort,
  OrmAdapter,
  PivotLink,
  PivotPort,
  ReadPort,
  TransactionHandle,
  TransactionPort,
  WritePort,
} from '../../../src/core/ports.js';
import { CoreConfigurationError } from '../../../src/core/errors.js';
import type { ModelDefinition, ModelRef, PivotDefinition, RelationDefinition } from '../../../src/core/metadata.js';
import { defineModel } from '../../../src/core/model-options.js';
import type { ModelSource } from '../../../src/core/model-options.js';
import { CommitQueue } from '../../../src/core/transactions.js';
import { keyOf } from '../../../src/core/values.js';
import type { Row } from '../../../src/core/values.js';
import { FakePostgresError, MemoryDatabase } from './memory-database.js';
import type { TableConstraints } from './memory-database.js';

export interface MemoryModel extends ModelSource {
  constraints?: TableConstraints;
}

/** Fixed clock: what the adapter writes in timestamps. */
const NOW = '2025-06-15 12:00:00';

/**
 * Reference implementation of every port over plain arrays. It behaves like
 * PostgreSQL where the contract depends on the engine: nulls order last, typed
 * operands, SQLSTATE errors.
 */
export class MemoryAdapter implements OrmAdapter {
  readonly database = new MemoryDatabase();
  /** One entry per port call, to assert how many queries a request costs. */
  readonly calls: string[] = [];
  /** Set to make the next write fail, to test rollbacks. */
  failNextWrite: Error | null = null;

  private readonly sources: Map<ModelRef, MemoryModel>;
  private readonly definitions = new Map<ModelRef, ModelDefinition>();

  constructor(
    models: readonly MemoryModel[],
    private readonly connectionInfo: Readonly<Record<string, Omit<ConnectionInfo, 'name'>>>,
    /** Constraints of the tables no model describes, by `connection.table`. */
    private readonly tables: Readonly<Record<string, TableConstraints>> = {},
  ) {
    this.sources = new Map(models.map((model) => [model.ref, model]));
  }

  seed(connection: string, table: string, rows: readonly Row[]): void {
    const target = this.database.table(connection, table);
    target.rows = rows.map((row) => structuredClone(row));
    target.nextId = Math.max(0, ...rows.map((row) => Number(row['id'] ?? 0))) + 1;
  }

  readonly metadata: MetadataPort = {
    describe: (ref) => {
      const known = this.definitions.get(ref);
      if (known) return known;
      const source = this.sources.get(ref);
      if (!source) throw new CoreConfigurationError('Unknown model.');
      const definition = defineModel(source, (target) => this.metadata.describe(target));
      this.definitions.set(ref, definition);
      return definition;
    },
  };

  readonly connections: ConnectionRegistry = {
    describe: (name) => {
      const info = this.connectionInfo[name];
      if (!info) throw new CoreConfigurationError(`Unknown connection '${name}'.`);
      return { name, ...info };
    },
  };

  readonly reads: ReadPort = {
    find: (plan, tx) =>
      this.call('find', plan.model.table, plan.model.connection, tx, () => {
        const { model, metrics = [], offset = 0 } = plan;
        const matching = this.database
          .rowsOf(model)
          .filter((row) => this.database.matches(model, row, plan.where))
          .map((row) => {
            const measured = metrics.map(({ alias, function: name, column, relation, where }) => {
              const related = this.database.related(model, relation, row, where);
              return [alias, this.database.aggregate(relation.target(), related, name, column)] as const;
            });
            return { ...row, ...Object.fromEntries(measured) };
          });
        const sorted = this.database.sort(model, matching, plan.order);
        const rows = sorted.map((row) => {
          const out: Row = {};
          for (const { column, path, as } of plan.columns) {
            let value: unknown = (row as Row)[column];
            for (const key of path ?? []) value = (value as Record<string, unknown> | null | undefined)?.[key];
            out[as] = path && value !== null && value !== undefined && typeof value !== 'object' ? String(value) : (value ?? null);
          }
          for (const { alias } of metrics) out[alias] = (row as Row)[alias];
          return structuredClone(out);
        });
        const distinct = plan.distinct
          ? [...new Map(rows.map((row) => [JSON.stringify(row), row])).values()]
          : rows;
        return distinct.slice(offset, plan.limit === undefined ? undefined : offset + plan.limit);
      }),
    count: (model, where, tx) =>
      this.call(
        'count',
        model.table,
        model.connection,
        tx,
        () => this.database.rowsOf(model).filter((row) => this.database.matches(model, row, where)).length,
      ),
    aggregate: (model, metrics, where, tx) =>
      this.call('aggregate', model.table, model.connection, tx, () => {
        const rows = this.database.rowsOf(model).filter((row) => this.database.matches(model, row, where));
        return Object.fromEntries(
          metrics.map((metric) => [metric.alias, this.database.aggregate(model, rows, metric.function, metric.column)]),
        );
      }),
  };

  readonly writes: WritePort = {
    insert: (model, values, tx) =>
      this.write('insert', model, tx, () => {
        const constraints = this.constraintsOf(model);
        const table = this.database.table(model.connection, model.table);
        const row: Row = {};
        for (const column of model.columns) {
          const given = values[column.name];
          row[column.name] =
            given === undefined ? (constraints.defaults?.[column.name] ?? null) : this.database.store(model, column.name, given);
        }
        for (const column of model.timestamps) row[column] = NOW;
        if (row['id'] === null && model.keyColumns.includes('id')) row['id'] = table.nextId++;
        this.assertValid(model, row, null);
        table.rows.push(row);
        return structuredClone(row);
      }),
    update: (model, key, values, tx) =>
      this.write('update', model, tx, () => {
        const row = this.byKey(model, key);
        const next = { ...row };
        for (const [column, value] of Object.entries(values)) next[column] = this.database.store(model, column, value);
        if (model.timestamps.includes('updated_at')) next['updated_at'] = NOW;
        this.assertValid(model, next, row);
        Object.assign(row, next);
        return structuredClone(row);
      }),
    softDelete: (model, keys, tx) =>
      this.write('softDelete', model, tx, () => {
        for (const key of keys) this.byKey(model, key)[model.softDeleteColumn ?? ''] = NOW;
        return keys.length;
      }),
    restore: (model, key, tx) =>
      this.write('restore', model, tx, () => {
        const row = this.byKey(model, key);
        row[model.softDeleteColumn ?? ''] = null;
        return structuredClone(row);
      }),
    delete: (model, keys, tx) =>
      this.write('delete', model, tx, () => {
        const table = this.database.table(model.connection, model.table);
        for (const key of keys) {
          const row = this.byKey(model, key);
          this.assertUnreferenced(model, row);
          table.rows.splice(table.rows.indexOf(row), 1);
        }
        return keys.length;
      }),
  };

  readonly pivots: PivotPort = {
    links: (relation, by, tx) => {
      const pivot = pivotOf(relation);
      return this.call('links', pivot.table, pivot.connection, tx, () =>
        this.linkRows(pivot, by.parentKeys, by.relatedKeys)
          .slice(0, by.limit)
          .map((row): PivotLink => {
            const shown = [pivot.parentKey, pivot.relatedKey, ...pivot.columns];
            return {
              parentKey: row[pivot.parentKey],
              relatedKey: row[pivot.relatedKey],
              pivot: Object.fromEntries(shown.map((column) => [column, row[column] ?? null])),
            };
          }),
      );
    },
    attach: (relation, parentKey, entries, tx) => {
      const pivot = pivotOf(relation);
      return this.call('attach', pivot.table, pivot.connection, tx, () => {
        this.failIfAsked();
        const constraints = this.constraintsOf(pivot);
        const table = this.database.table(pivot.connection, pivot.table);
        for (const { id, values } of entries) {
          if (this.linkRows(pivot, [parentKey], [id]).length) {
            throw duplicate([pivot.parentKey, pivot.relatedKey], [parentKey, id]);
          }
          const row: Row = {
            ...constraints.defaults,
            ...pivot.constraints,
            ...values,
            [pivot.parentKey]: parentKey,
            [pivot.relatedKey]: id,
          };
          this.assertReferences(pivot, row);
          table.rows.push(row);
        }
      });
    },
    detach: (relation, parentKey, relatedKeys, tx) => {
      const pivot = pivotOf(relation);
      return this.call('detach', pivot.table, pivot.connection, tx, () => {
        this.failIfAsked();
        const table = this.database.table(pivot.connection, pivot.table);
        const removed = this.linkRows(pivot, [parentKey], relatedKeys);
        table.rows = table.rows.filter((row) => !removed.includes(row));
        return removed.length;
      });
    },
    update: (relation, parentKey, relatedKey, values, tx) => {
      const pivot = pivotOf(relation);
      return this.call('updatePivot', pivot.table, pivot.connection, tx, () => {
        this.failIfAsked();
        const rows = this.linkRows(pivot, [parentKey], [relatedKey]);
        for (const row of rows) Object.assign(row, values);
        return rows.length;
      });
    },
  };

  readonly transactions: TransactionPort = {
    run: async (connection, work, parent) => {
      this.connections.describe(connection);
      if (parent) {
        if (parent.connection !== connection) throw new Error('A transaction cannot join another connection.');
        return work(parent);
      }
      const queue = new CommitQueue();
      const rollback = this.database.snapshot();
      this.calls.push(`begin ${connection}`);
      let result;
      try {
        result = await work(queue.handle(connection, {}));
      } catch (error) {
        rollback();
        this.calls.push(`rollback ${connection}`);
        throw error;
      }
      this.calls.push(`commit ${connection}`);
      await queue.flush();
      return result;
    },
  };

  // ── Internals ───────────────────────────────────────────────────────────────

  /** Every call must stay on the connection of its transaction. */
  private async call<T>(
    operation: string,
    table: string,
    connection: string,
    tx: TransactionHandle | undefined,
    work: () => T,
  ): Promise<T> {
    if (tx && tx.connection !== connection) {
      throw new Error(`${operation} ${table} runs on '${connection}' with a transaction of '${tx.connection}'.`);
    }
    this.calls.push(`${operation} ${table}`);
    await Promise.resolve();
    return work();
  }

  private write<T>(operation: string, model: ModelDefinition, tx: TransactionHandle, work: () => T): Promise<T> {
    return this.call(operation, model.table, model.connection, tx, () => {
      this.failIfAsked();
      return work();
    });
  }

  private failIfAsked(): void {
    const error = this.failNextWrite;
    this.failNextWrite = null;
    if (error) throw error;
  }

  private byKey(model: ModelDefinition, key: Row): Row {
    const missing = model.keyColumns.filter((column) => key[column] === undefined);
    if (missing.length) throw new Error(`Incomplete key: ${missing.join(', ')}.`);
    const row = this.database
      .rowsOf(model)
      .find((candidate) => model.keyColumns.every((column) => keyOf(candidate[column]) === keyOf(key[column])));
    if (!row) throw new Error(`No row for ${JSON.stringify(key)} in ${model.table}.`);
    return row;
  }

  private linkRows(pivot: PivotDefinition, parents?: readonly unknown[], related?: readonly unknown[]): Row[] {
    const within = (value: unknown, keys?: readonly unknown[]): boolean =>
      keys === undefined || keys.some((key) => keyOf(key) === keyOf(value));
    return this.database
      .table(pivot.connection, pivot.table)
      .rows.filter(
        (row) =>
          within(row[pivot.parentKey], parents) &&
          within(row[pivot.relatedKey], related) &&
          Object.entries(pivot.constraints ?? {}).every(([column, value]) => row[column] === value),
      );
  }

  private constraintsOf({ table, connection }: { table: string; connection: string }): TableConstraints {
    for (const source of this.sources.values()) {
      if (source.table === table && source.connection === connection) return source.constraints ?? {};
    }
    return this.tables[`${connection}.${table}`] ?? {};
  }

  private assertReferences({ table, connection }: { table: string; connection: string }, row: Row): void {
    for (const [column, target] of Object.entries(this.constraintsOf({ table, connection }).references ?? {})) {
      const value = row[column];
      const found = this.database.table(connection, target).rows.some((parent) => parent['id'] === value);
      if (value === null || found) continue;
      const detail = `Key (${column})=(${String(value)}) is not present in table "${target}".`;
      throw new FakePostgresError('23503', `insert or update on table "${table}" violates foreign key`, detail);
    }
  }

  private assertValid(model: ModelDefinition, row: Row, current: Row | null): void {
    const { unique = [], required = [], checks = {} } = this.constraintsOf(model);
    for (const column of required) {
      if (row[column] !== null) continue;
      const message = `null value in column "${column}" of relation "${model.table}" violates not-null constraint`;
      throw new FakePostgresError('23502', message, `Failing row contains (${JSON.stringify(row)}).`, column);
    }
    for (const [column, accepts] of Object.entries(checks)) {
      if (row[column] !== null && !accepts(row[column])) {
        throw new FakePostgresError('23514', `new row violates check constraint "${model.table}_${column}_check"`);
      }
    }
    this.assertReferences(model, row);
    for (const columns of [model.keyColumns, ...unique]) {
      const values = columns.map((column) => row[column]);
      const taken = this.database
        .rowsOf(model)
        .some((other) => other !== current && columns.every((column) => other[column] === row[column]));
      if (taken && !values.includes(null)) throw duplicate(columns, values);
    }
  }

  private assertUnreferenced(model: ModelDefinition, row: Row): void {
    const modelled = [...this.sources.values()].map(
      (source) => [`${source.connection}.${source.table}`, source.constraints ?? {}] as const,
    );
    for (const [name, constraints] of [...modelled, ...Object.entries(this.tables)]) {
      const [connection = '', child = ''] = name.split('.');
      if (connection !== model.connection) continue;
      for (const [column, table] of Object.entries(constraints.references ?? {})) {
        if (table !== model.table) continue;
        if (this.database.table(connection, child).rows.some((candidate) => candidate[column] === row['id'])) {
          const detail = `Key (id)=(${String(row['id'])}) is still referenced from table "${child}".`;
          throw new FakePostgresError('23503', `update or delete on table "${table}" violates foreign key`, detail);
        }
      }
    }
  }
}

function pivotOf(relation: RelationDefinition): PivotDefinition {
  if (!relation.pivot) throw new Error(`${relation.name} has no pivot.`);
  return relation.pivot;
}

function duplicate(columns: readonly string[], values: readonly unknown[]): FakePostgresError {
  return new FakePostgresError(
    '23505',
    'duplicate key value violates unique constraint',
    `Key (${columns.join(', ')})=(${values.map(String).join(', ')}) already exists.`,
  );
}
