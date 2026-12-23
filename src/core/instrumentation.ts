import type { OrmAdapter, QueryInstrumentation } from './ports.js';

/** Wraps an adapter so every read, write and pivot call is reported once, with its duration. */
export function instrumentAdapter(adapter: OrmAdapter, observer: QueryInstrumentation): OrmAdapter {
  const observe = async <T>(
    connection: string,
    operation: string,
    model: string,
    call: () => Promise<T>,
    rows?: (result: T) => number,
  ): Promise<T> => {
    const start = performance.now();
    const report = (failed: boolean, count?: number): void =>
      observer.onQuery({
        connection,
        operation,
        model,
        durationMs: performance.now() - start,
        ...(count === undefined ? {} : { rows: count }),
        failed,
      });
    let result: T;
    try {
      result = await call();
    } catch (error) {
      report(true);
      throw error;
    }
    report(false, rows?.(result));
    return result;
  };
  const { reads, writes, pivots } = adapter;
  const size = (rows: readonly unknown[]): number => rows.length;
  return {
    metadata: adapter.metadata,
    connections: adapter.connections,
    transactions: adapter.transactions,
    ...(adapter.driverError ? { driverError: (error: unknown) => adapter.driverError?.(error) ?? null } : {}),
    reads: {
      find: (plan, tx) => observe(plan.model.connection, 'find', plan.model.name, () => reads.find(plan, tx), size),
      count: (model, where, tx) =>
        observe(model.connection, 'count', model.name, () => reads.count(model, where, tx)),
      aggregate: (model, metrics, where, tx) =>
        observe(model.connection, 'aggregate', model.name, () => reads.aggregate(model, metrics, where, tx)),
    },
    writes: {
      insert: (model, values, tx) =>
        observe(model.connection, 'insert', model.name, () => writes.insert(model, values, tx)),
      update: (model, key, values, tx) =>
        observe(model.connection, 'update', model.name, () => writes.update(model, key, values, tx)),
      softDelete: (model, keys, tx) =>
        observe(model.connection, 'softDelete', model.name, () => writes.softDelete(model, keys, tx)),
      restore: (model, key, tx) =>
        observe(model.connection, 'restore', model.name, () => writes.restore(model, key, tx)),
      delete: (model, keys, tx) => observe(model.connection, 'delete', model.name, () => writes.delete(model, keys, tx)),
    },
    pivots: {
      links: (relation, by, tx) =>
        observe(pivotOf(relation).connection, 'pivot.links', pivotOf(relation).table, () => pivots.links(relation, by, tx), size),
      attach: (relation, key, entries, tx) =>
        observe(pivotOf(relation).connection, 'pivot.attach', pivotOf(relation).table, () =>
          pivots.attach(relation, key, entries, tx),
        ),
      detach: (relation, key, relatedKeys, tx) =>
        observe(pivotOf(relation).connection, 'pivot.detach', pivotOf(relation).table, () =>
          pivots.detach(relation, key, relatedKeys, tx),
        ),
      update: (relation, key, relatedKey, values, tx) =>
        observe(pivotOf(relation).connection, 'pivot.update', pivotOf(relation).table, () =>
          pivots.update(relation, key, relatedKey, values, tx),
        ),
    },
  };
}

function pivotOf(relation: { pivot?: { connection: string; table: string } }): { connection: string; table: string } {
  return relation.pivot ?? { connection: '', table: '' };
}
