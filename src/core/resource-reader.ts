import { assertAggregatesAllowed, aggregateRelation, metricValue } from './aggregate-policy.js';
import { aggregateRequest, normalizeAggregates } from './aggregate-spec.js';
import type { AggregateSpec } from './aggregate-spec.js';
import { join, notTrashed, relatedScope } from './ast.js';
import type { FilterNode, OrderTerm, RelationNode } from './ast.js';
import { selectColumns, wholeRow } from './column-guard.js';
import { transactionFor } from './cross-connection.js';
import { LoadedRecord } from './loaded-record.js';
import type { ModelDefinition, RelationDefinition } from './metadata.js';
import type { FilterBudget } from './oper-parser.js';
import { parseOrderBy, withTieBreaker } from './order-by.js';
import { assertRowLimit, cursorEnvelope, pageEnvelope, planCursor, readCursorPage } from './pagination.js';
import type { CursorPlan, PageRequest } from './pagination.js';
import type { ColumnSelection, RelationMetric, TransactionHandle } from './ports.js';
import type { ReadParams } from './read-params.js';
import { buildLoadTree, linkColumns, narrowLoadTree, withLinkColumns } from './relation-loader.js';
import type { LoadTree } from './relation-loader.js';
import { parseRelationOper } from './relation-oper.js';
import { parseRelations } from './relation-paths.js';
import type { RequestContext } from './request-context.js';
import type { CoreRuntime } from './runtime.js';
import { serializeRecord } from './serializer.js';
import type { Row } from './values.js';

/** Limits a read to the rows of one parent and, for many-to-many, attaches their pivot. */
export interface ReadScope {
  readonly where: FilterNode;
  readonly pivot?: { readonly relation: RelationDefinition; readonly parentKey: unknown };
}

/** A request resolved against the metadata. Nothing has been read yet. */
export interface PreparedRead {
  readonly model: ModelDefinition;
  readonly where: FilterNode | null;
  readonly order: readonly OrderTerm[];
  readonly columns: readonly ColumnSelection[];
  readonly tree: LoadTree;
  readonly metrics: readonly RelationMetric[];
  readonly aggregate: readonly AggregateSpec[] | null;
  readonly scope: ReadScope | null;
  /** Every model the answer depends on, the resource first. */
  readonly models: readonly ModelDefinition[];
}

export interface PrepareOptions {
  /** Relation endpoints use the space-separated `oper` and the short cursor envelope. */
  readonly endpoint?: 'resource' | 'relation';
  readonly scope?: ReadScope;
  /** Reads one known record: filters and order do not apply. */
  readonly single?: boolean;
}

export type RecordPage =
  | { readonly mode: 'all'; readonly records: LoadedRecord[] }
  | { readonly mode: 'page'; readonly records: LoadedRecord[]; readonly total: number; readonly request: { page: number; size: number } }
  | {
      readonly mode: 'cursor';
      readonly records: LoadedRecord[];
      readonly size: number;
      readonly cursors: { next: string | null; previous: string | null; hasMore: boolean };
    };

/** Turns read parameters into plans, runs them through the ports and shapes the answers. */
export class ResourceReader {
  constructor(private readonly runtime: CoreRuntime) {}

  async prepare(
    model: ModelDefinition,
    input: ReadParams,
    request: RequestContext,
    options: PrepareOptions = {},
  ): Promise<PreparedRead> {
    const { config, filters } = this.runtime;
    const params = normalizeAggregates({ ...input }, config) as ReadParams;
    assertAggregatesAllowed(model, { ...params }, config.filtering);

    const requested = parseRelations(params.relations, model, config.filtering);
    const tree = buildLoadTree(model, requested, config.filtering);
    // The authoriser sees only valid paths; what it drops is not loaded.
    const authorized = await this.runtime.relationAuthorizer.filter(model, requested, request);
    const allowed = authorized.length === requested.length ? tree : buildLoadTree(model, authorized, config.filtering);

    const budget: FilterBudget = { conditions: 0 };
    const parse = (target: ModelDefinition, attr: Readonly<Record<string, unknown>>, oper: unknown): FilterNode | null =>
      join('and', [
        filters.parseAttr(target, attr),
        options.endpoint === 'relation'
          ? parseRelationOper(target, oper, this.dialect(target), config.filtering, budget)
          : filters.parseOper(target, oper, budget),
      ]);
    const where = options.single ? null : parse(model, params.attr ?? {}, params.oper);
    if (params._nested && options.endpoint !== 'relation') {
      narrowLoadTree(allowed, filters.relationFilters(params.oper), filters, budget);
    }
    const columns = selectColumns(model, params.select ?? ['*']);

    const { aggregate, withAggregates = [] } = aggregateRequest({ ...params });
    const metrics = withAggregates.map((spec, index): RelationMetric => {
      const relation = aggregateRelation(model, spec.relation, `with_aggregates.${index}`, config.filtering);
      return {
        alias: spec.as,
        function: spec.function,
        column: spec.column,
        relation,
        where: relatedScope(relation, parse(relation.target(), spec.attr, spec.oper)),
      };
    });
    const aliases = metrics.map((metric) => metric.alias);
    const order = options.single ? [] : parseOrderBy(model, params.orderby, config.filtering, aliases);
    const prepared: PreparedRead = {
      model,
      where,
      order: withTieBreaker(model, order),
      columns,
      tree: allowed,
      metrics,
      aggregate: aggregate ?? null,
      scope: options.scope ?? null,
      models: [],
    };
    return { ...prepared, models: modelsOf(prepared) };
  }

  /** Global metrics of the filtered rows. */
  async aggregate(prepared: PreparedRead, tx?: TransactionHandle): Promise<Row> {
    const { model } = prepared;
    const specs = prepared.aggregate ?? [];
    const row = await this.runtime.adapter.reads.aggregate(
      model,
      specs.map((spec) => ({ alias: spec.as, function: spec.function, column: spec.column })),
      await this.resolveWhere(prepared, tx),
      transactionFor(tx, model.connection),
    );
    return Object.fromEntries(
      specs.map((spec) => [spec.as, metricValue(spec.function, row[spec.as], columnType(model, spec.column))]),
    );
  }

  /** All rows, one page or one cursor page, with their relations loaded. */
  async read(
    prepared: PreparedRead,
    page: PageRequest | null,
    request: RequestContext,
    tx?: TransactionHandle,
  ): Promise<RecordPage> {
    const where = await this.resolveWhere(prepared, tx);
    if (!page) return { mode: 'all', records: await this.fetchAll(prepared, where, tx) };
    if (page.mode === 'page') {
      const total = await this.runtime.adapter.reads.count(
        prepared.model,
        where,
        transactionFor(tx, prepared.model.connection),
      );
      const offset = (page.page - 1) * page.size;
      const records = offset < total ? await this.fetch(prepared, { where, limit: page.size, offset }, tx) : [];
      return { mode: 'page', records, total, request: page };
    }
    // Laravel also takes the cursor from `?cursor=`, which is what `next_page_url` carries.
    const cursorRequest = { cursor: page.cursor ?? request.query['cursor'], size: page.size };
    const plan = planCursor(prepared.model, prepared.order, cursorRequest, this.dialect(prepared.model));
    const records = await this.fetch(
      prepared,
      { where: join('and', [where, plan.where]), limit: plan.limit, cursor: plan },
      tx,
    );
    const { rows, next, previous, hasMore } = readCursorPage(
      prepared.model,
      plan,
      records.map((record) => record.values),
      cursorRequest,
    );
    const byValues = new Map(records.map((record) => [record.values, record]));
    return {
      mode: 'cursor',
      records: rows.map((row) => byValues.get(row)).filter((record): record is LoadedRecord => record !== undefined),
      size: page.size,
      cursors: { next, previous, hasMore },
    };
  }

  /** First row that matches, or `null`. */
  async first(prepared: PreparedRead, tx?: TransactionHandle): Promise<LoadedRecord | null> {
    const records = await this.fetch(prepared, { where: await this.resolveWhere(prepared, tx), limit: 1 }, tx);
    return records[0] ?? null;
  }

  /** Every row, unless there are more than `maxPageSize`: then nothing else is read. */
  fetchAll(prepared: PreparedRead, where: FilterNode | null, tx?: TransactionHandle): Promise<LoadedRecord[]> {
    const { maxPageSize } = this.runtime.config.filtering;
    return this.fetch(prepared, { where, ...(maxPageSize === null ? {} : { limit: maxPageSize + 1, complete: true }) }, tx);
  }

  async fetch(
    prepared: PreparedRead,
    plan: { where: FilterNode | null; limit?: number; offset?: number; cursor?: CursorPlan; complete?: boolean },
    tx?: TransactionHandle,
  ): Promise<LoadedRecord[]> {
    const { model, tree, scope } = prepared;
    const order = plan.cursor?.order ?? prepared.order;
    const links = linkColumns(tree);
    if (scope?.pivot) links.push(scope.pivot.relation.foreignKey);
    if (plan.cursor) links.push(...plan.cursor.order.map((term) => term.column));
    const { columns, visible } = withLinkColumns(prepared.columns, links);
    const metrics: RelationMetric[] = [];
    for (const metric of prepared.metrics) {
      metrics.push({ ...metric, where: await this.runtime.planner.resolve(metric.relation.target(), metric.where, tx) });
    }
    const rows = await this.runtime.adapter.reads.find(
      {
        model,
        columns,
        where: plan.where,
        order,
        ...(metrics.length ? { metrics } : {}),
        ...(plan.limit === undefined ? {} : { limit: plan.limit }),
        ...(plan.offset ? { offset: plan.offset } : {}),
      },
      transactionFor(tx, model.connection),
    );
    if (plan.complete) assertRowLimit(rows.length, this.runtime.config.filtering.maxPageSize);
    const shown = visible && new Set([...visible, ...metrics.map((metric) => metric.alias)]);
    const values = rows.map((row) => withMetrics(row, metrics));
    const pivots = scope?.pivot ? await this.pivotsOf(scope.pivot, values, tx) : null;
    const records = values.map((row) => {
      const pivot = pivots?.get(row[scope?.pivot?.relation.foreignKey ?? '']);
      return new LoadedRecord(model, row, shown, pivot ?? null);
    });
    await this.runtime.loader.load(records, tree, tx);
    return records;
  }

  resolveWhere(prepared: PreparedRead, tx?: TransactionHandle): Promise<FilterNode | null> {
    const { model, where, scope } = prepared;
    return this.runtime.planner.resolve(model, join('and', [scope?.where, notTrashed(model), where]), tx);
  }

  private async pivotsOf(
    { relation, parentKey }: { relation: RelationDefinition; parentKey: unknown },
    rows: readonly Row[],
    tx?: TransactionHandle,
  ): Promise<{ get(key: unknown): { key: string; values: Row } | undefined }> {
    const relatedKeys = rows.map((row) => row[relation.foreignKey]);
    const byKey = new Map<string, Row>();
    if (relation.pivot && relatedKeys.length) {
      const connection = transactionFor(tx, relation.pivot.connection);
      const { batchSize } = this.runtime.config.relations;
      for (let index = 0; index < relatedKeys.length; index += batchSize) {
        const batch = relatedKeys.slice(index, index + batchSize);
        const links = await this.runtime.adapter.pivots.links(
          relation,
          { parentKeys: [parentKey], relatedKeys: batch },
          connection,
        );
        for (const link of links) byKey.set(String(link.relatedKey), link.pivot);
      }
    }
    const outputKey = relation.pivot?.outputKey ?? 'pivot';
    return {
      get(key) {
        const values = byKey.get(String(key));
        return values && { key: outputKey, values };
      },
    };
  }

  private dialect(model: ModelDefinition): ReturnType<CoreRuntime['adapter']['connections']['describe']>['dialect'] {
    return this.runtime.adapter.connections.describe(model.connection).dialect;
  }
}

/** Laravel's answer for each kind of page. */
export function envelope(page: RecordPage, request: RequestContext, endpoint: 'resource' | 'relation'): Row {
  const data = page.records.map(serializeRecord);
  if (page.mode === 'all') return { data };
  if (page.mode === 'page') return { ...pageEnvelope(data, page.total, page.request, request.url) };
  if (endpoint === 'relation') return { data, next_cursor: page.cursors.next, has_more: page.cursors.hasMore };
  return { ...cursorEnvelope(data, page.size, page.cursors, request.url) };
}

function withMetrics(row: Row, metrics: readonly RelationMetric[]): Row {
  if (metrics.length === 0) return row;
  const out = { ...row };
  for (const { alias, function: name, relation, column } of metrics) {
    out[alias] = metricValue(name, row[alias], columnType(relation.target(), column));
  }
  return out;
}

function columnType(model: ModelDefinition, name: string): ModelDefinition['columns'][number]['type'] {
  return model.columns.find((column) => column.name === name)?.type ?? 'unknown';
}

/** Models behind filters, order, metrics and loaded relations: a write to any of them changes the answer. */
function modelsOf(prepared: PreparedRead): ModelDefinition[] {
  const models = new Set<ModelDefinition>([prepared.model]);
  const visitFilter = (node: FilterNode | null): void => {
    if (node?.kind === 'group') node.children.forEach(visitFilter);
    if (node?.kind === 'relation') {
      models.add(node.relation.target());
      visitFilter(node.where);
    }
  };
  const visitTree = (tree: LoadTree): void => {
    for (const { relation, children, where } of tree.values()) {
      models.add(relation.target());
      visitFilter(where);
      visitTree(children);
    }
  };
  visitFilter(prepared.where);
  visitTree(prepared.tree);
  for (const term of prepared.order) {
    if (term.kind === 'relation') for (const hop of term.hops) models.add(hop.relation.target());
  }
  for (const metric of prepared.metrics) {
    models.add(metric.relation.target());
    visitFilter(metric.where);
  }
  return [...models];
}

/** The rows of `relation` reachable from one parent, as a filter on the related model. */
export function scopeOf(parent: ModelDefinition, relation: RelationDefinition, parentKey: unknown): ReadScope {
  if (parentKey === null || parentKey === undefined) return { where: { kind: 'constant', value: false } };
  const { pivot } = relation;
  if (!pivot) {
    const where = join('and', [
      { kind: 'keys', column: relation.foreignKey, values: [parentKey] },
      relatedScope(relation),
    ]);
    return { where: where ?? { kind: 'constant', value: false } };
  }
  // Seen from the related side: rows with a link to this parent. The database resolves it,
  // so the number of links does not matter while both share a connection.
  const inverse: RelationDefinition = {
    name: relation.name,
    outputKey: relation.outputKey,
    kind: 'belongsToMany',
    localKey: relation.foreignKey,
    foreignKey: relation.localKey,
    target: () => parent,
    pivot: { ...pivot, parentKey: pivot.relatedKey, relatedKey: pivot.parentKey },
  };
  const linked: RelationNode = {
    kind: 'relation',
    relation: inverse,
    where: { kind: 'keys', column: relation.localKey, values: [parentKey] },
  };
  return { where: linked, pivot: { relation, parentKey } };
}

/** Whole row, without relations: what writes work with. */
export function plainRead(model: ModelDefinition, scope: ReadScope | null = null): PreparedRead {
  return {
    model,
    where: null,
    order: withTieBreaker(model, []),
    columns: wholeRow(model),
    tree: new Map(),
    metrics: [],
    aggregate: null,
    scope,
    models: [model],
  };
}
