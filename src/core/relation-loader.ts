import { join, keysIn, relatedScope } from './ast.js';
import type { FilterNode } from './ast.js';
import { selectColumns, wholeRow } from './column-guard.js';
import type { CoreConfig } from './config.js';
import { transactionFor } from './cross-connection.js';
import type { CrossConnectionPlanner } from './cross-connection.js';
import { LoadedRecord } from './loaded-record.js';
import { isToOne } from './metadata.js';
import type { ModelDefinition, RelationDefinition } from './metadata.js';
import type { FilterBudget, FilterParser } from './oper-parser.js';
import type { ColumnSelection, OrmAdapter, PivotLink, TransactionHandle } from './ports.js';
import { withTieBreaker } from './order-by.js';
import { deniedForLoading, resolvePath } from './relation-paths.js';
import type { RelationRequest } from './relation-paths.js';
import { chunk, keyOf, uniqueKeys } from './values.js';

interface LoadNode {
  readonly relation: RelationDefinition;
  /** Columns to output; `null` is the whole row. */
  columns: ColumnSelection[] | null;
  where: FilterNode | null;
  readonly children: LoadTree;
}

/** Relations to load, by name, each with its own nested tree. */
export type LoadTree = Map<string, LoadNode>;

/** Merges the requested paths into one tree, checking whitelist and fields. */
export function buildLoadTree(
  model: ModelDefinition,
  requests: readonly RelationRequest[],
  config: CoreConfig['filtering'],
): LoadTree {
  const tree: LoadTree = new Map();
  for (const { segments, fields } of requests) {
    let level = tree;
    let node: LoadNode | undefined;
    for (const relation of resolvePath(model, segments, config, deniedForLoading)) {
      node = level.get(relation.name) ?? { relation, columns: null, where: null, children: new Map() };
      level.set(relation.name, node);
      level = node.children;
    }
    if (node && fields) node.columns = fieldColumns(node.relation, fields, segments.length === 1);
  }
  return tree;
}

/** Fields of a direct relation also output the related key and, for has-one/many, its foreign key. */
function fieldColumns(relation: RelationDefinition, fields: readonly string[], direct: boolean): ColumnSelection[] {
  const target = relation.target();
  const columns = selectColumns(target, fields);
  if (!direct) return columns;
  const linked = relation.kind === 'hasOne' || relation.kind === 'hasMany' ? [relation.foreignKey] : [];
  const extra = [...new Set([...linked, target.primaryKey])].filter((name) => !columns.some(({ as }) => as === name));
  return [...extra.map((name) => ({ column: name, as: name })), ...columns];
}

/** Applies top-level relation filters of `oper` to the relations being loaded (`_nested=true`). */
export function narrowLoadTree(
  tree: LoadTree,
  filters: Readonly<Record<string, unknown>>,
  parser: FilterParser,
  budget: FilterBudget,
): void {
  for (const [path, oper] of Object.entries(filters)) {
    let level: LoadTree | undefined = tree;
    let node: LoadNode | undefined;
    for (const name of path.split('.')) {
      node = level?.get(name);
      level = node?.children;
    }
    if (node) node.where = join('and', [node.where, parser.parseOper(node.relation.target(), oper, budget)]);
  }
}

/** Adds the link columns a tree needs to the output columns, and tells which keys are output. */
export function withLinkColumns(
  columns: readonly ColumnSelection[],
  links: readonly string[],
): { columns: ColumnSelection[]; visible: ReadonlySet<string> | null } {
  const missing = [...new Set(links)].filter((link) => !columns.some(({ as }) => as === link));
  return {
    columns: [...columns, ...missing.map((name) => ({ column: name, as: name }))],
    visible: missing.length ? new Set(columns.map(({ as }) => as)) : null,
  };
}

export function linkColumns(tree: LoadTree): string[] {
  return [...tree.values()].map((node) => node.relation.localKey);
}

/**
 * Loads relations in batches of keys: one query per relation and batch (two for
 * many-to-many), whatever the number of parents and whichever the connection.
 */
export class RelationLoader {
  constructor(
    private readonly adapter: Pick<OrmAdapter, 'reads' | 'pivots'>,
    private readonly planner: CrossConnectionPlanner,
    private readonly config: Pick<CoreConfig, 'relations'>,
  ) {}

  async load(records: readonly LoadedRecord[], tree: LoadTree, tx?: TransactionHandle): Promise<void> {
    if (records.length === 0) return;
    for (const node of tree.values()) await this.loadNode(records, node, tx);
  }

  private async loadNode(records: readonly LoadedRecord[], node: LoadNode, tx?: TransactionHandle): Promise<void> {
    const { relation } = node;
    const parentKeys = uniqueKeys(records.map((record) => record.values[relation.localKey]));
    const matches = relation.pivot
      ? await this.throughPivot(relation, relation.pivot.connection, node, parentKeys, tx)
      : groupBy(await this.related(node, parentKeys, tx), (record) => record.values[relation.foreignKey]);
    for (const record of records) {
      const key = record.values[relation.localKey];
      const found = key === null || key === undefined ? [] : (matches.get(keyOf(key)) ?? []);
      record.relations.set(relation.name, isToOne(relation) ? (found[0] ?? null) : found);
    }
  }

  private async throughPivot(
    relation: RelationDefinition,
    connection: string,
    node: LoadNode,
    parentKeys: readonly unknown[],
    tx?: TransactionHandle,
  ): Promise<Map<string, LoadedRecord[]>> {
    const links: PivotLink[] = [];
    for (const keys of chunk(parentKeys, this.config.relations.batchSize)) {
      links.push(...(await this.adapter.pivots.links(relation, { parentKeys: keys }, transactionFor(tx, connection))));
    }
    const related = await this.related(node, uniqueKeys(links.map((link) => link.relatedKey)), tx);
    const byRelated = groupBy(links, (link) => link.relatedKey);
    const out = new Map<string, LoadedRecord[]>();
    for (const record of related) {
      for (const link of byRelated.get(keyOf(record.values[relation.foreignKey])) ?? []) {
        // The same related row carries a different pivot under each parent.
        const linked = new LoadedRecord(record.model, record.values, record.visible, {
          key: relation.pivot?.outputKey ?? 'pivot',
          values: link.pivot,
        });
        for (const [name, value] of record.relations) linked.relations.set(name, value);
        push(out, keyOf(link.parentKey), linked);
      }
    }
    return out;
  }

  private async related(node: LoadNode, keys: readonly unknown[], tx?: TransactionHandle): Promise<LoadedRecord[]> {
    if (keys.length === 0) return [];
    const { relation } = node;
    const target = relation.target();
    const { columns, visible } = withLinkColumns(node.columns ?? wholeRow(target), [
      relation.foreignKey,
      ...linkColumns(node.children),
    ]);
    const scope = await this.planner.resolve(target, relatedScope(relation, node.where), tx);
    const records: LoadedRecord[] = [];
    for (const batch of chunk(keys, this.config.relations.batchSize)) {
      const rows = await this.adapter.reads.find(
        {
          model: target,
          columns,
          where: join('and', [keysIn(relation.foreignKey, batch), scope]),
          order: withTieBreaker(target, []),
        },
        transactionFor(tx, target.connection),
      );
      records.push(...rows.map((row) => new LoadedRecord(target, row, visible)));
    }
    await this.load(records, node.children, tx);
    return records;
  }
}

function groupBy<T>(items: readonly T[], keyFor: (item: T) => unknown): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) push(groups, keyOf(keyFor(item)), item);
  return groups;
}

function push<T>(groups: Map<string, T[]>, key: string, item: T): void {
  const group = groups.get(key);
  if (group) group.push(item);
  else groups.set(key, [item]);
}
