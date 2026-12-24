import { keysIn } from './ast.js';
import { modelNotFound, badRequest } from './errors.js';
import { buildTree, findNode, hierarchyFieldOf } from './hierarchy.js';
import type { HierarchyOptions, ListMode, ShowMode, TreeNode } from './hierarchy.js';
import type { LoadedRecord } from './loaded-record.js';
import type { ModelDefinition } from './metadata.js';
import { assertRowLimit } from './pagination.js';
import type { PreparedRead, ResourceReader } from './resource-reader.js';
import type { CoreRuntime } from './runtime.js';
import { serializeRecord } from './serializer.js';
import { chunk, keyOf, uniqueKeys } from './values.js';
import type { Row } from './values.js';

/** Reads trees level by level: one query per level, whatever the number of nodes. */
export class HierarchyReader {
  constructor(
    private readonly runtime: CoreRuntime,
    private readonly reader: ResourceReader,
  ) {}

  /** The whole tree of a list request; pagination, when `paged`, applies to its roots afterwards. */
  async list(prepared: PreparedRead, options: HierarchyOptions<ListMode>, paged: boolean): Promise<Row[]> {
    const field = hierarchyFieldOf(prepared.model, 'listing');
    const read = withTreeColumns(prepared, field);
    const matched = await this.reader.fetch(read, {
      where: await this.reader.resolveWhere(read),
      limit: this.maxNodes + 1,
    });
    this.assertSize(matched.length);
    const nodes = await this.expand(read, matched, options.mode, field);
    if (!paged) assertRowLimit(nodes.length, this.runtime.config.filtering.maxPageSize);
    return buildTree(nodes, options);
  }

  async show(prepared: PreparedRead, options: HierarchyOptions<ShowMode>, id: unknown): Promise<Row> {
    const { model } = prepared;
    const field = hierarchyFieldOf(model, 'show');
    const read = withTreeColumns(prepared, field);
    const record = await this.reader.first({ ...read, where: keysIn(model.primaryKey, [id]) });
    if (!record) throw modelNotFound(model, [id]);
    const single = buildTree(this.nodes([record], field), options)[0] ?? serializeRecord(record);
    if (options.mode === 'node_only') return single;
    const mode = options.mode;
    const tree = buildTree(await this.expand(read, [record], mode, field), options);
    // With ancestors the answer starts at the top; without them, at the requested record.
    if (mode !== 'with_descendants') return tree[0] ?? single;
    return findNode(tree, id, model.primaryKey, options.childrenKey) ?? single;
  }

  private async expand(
    read: PreparedRead,
    matched: readonly LoadedRecord[],
    mode: ListMode | ShowMode,
    field: string,
  ): Promise<TreeNode[]> {
    // Added nodes honour select and relations, but not the filters that chose the matches.
    const added: PreparedRead = { ...read, where: null, tree: withoutFilters(read.tree) };
    let records = [...matched];
    if (mode === 'root_filter') records = records.filter((record) => record.values[field] === null);
    if (mode === 'with_ancestors' || mode === 'full_branch') {
      const ancestors = await this.walk(added, records, field, 'up');
      records = [...records, ...ancestors.sort(byKey(read.model))];
    }
    if (mode === 'with_descendants' || mode === 'full_branch' || mode === 'root_filter') {
      records = [...records, ...(await this.walk(added, records, field, 'down'))];
    }
    return this.nodes(records, field);
  }

  /** Follows the hierarchy one level at a time. Known nodes are never read again, so cycles end. */
  private async walk(
    read: PreparedRead,
    start: readonly LoadedRecord[],
    field: string,
    direction: 'up' | 'down',
  ): Promise<LoadedRecord[]> {
    const { primaryKey } = read.model;
    const [target, source] = direction === 'up' ? [primaryKey, field] : [field, primaryKey];
    const known = new Set(start.map((record) => keyOf(record.values[primaryKey])));
    const found: LoadedRecord[] = [];
    const next = (records: readonly LoadedRecord[]): unknown[] => {
      const keys = uniqueKeys(records.map((record) => record.values[source]));
      return direction === 'up' ? keys.filter((key) => !known.has(keyOf(key))) : keys;
    };
    let frontier = next(start);
    while (frontier.length) {
      const level: LoadedRecord[] = [];
      for (const keys of chunk(frontier, this.runtime.config.relations.batchSize)) {
        const plan = { ...read, where: keysIn(target, keys) };
        const where = await this.reader.resolveWhere(plan);
        for (const record of await this.reader.fetch(plan, { where, limit: this.maxNodes + 1 })) {
          const key = keyOf(record.values[primaryKey]);
          if (known.has(key)) continue;
          known.add(key);
          level.push(record);
        }
        this.assertSize(known.size);
      }
      found.push(...level);
      frontier = next(level);
    }
    return found;
  }

  private nodes(records: readonly LoadedRecord[], field: string): TreeNode[] {
    return records.map((record) => ({
      id: record.values[record.model.primaryKey],
      parent: record.values[field],
      data: serializeRecord(record),
    }));
  }

  private get maxNodes(): number {
    return this.runtime.config.hierarchy.maxNodes;
  }

  private assertSize(size: number): void {
    if (size > this.maxNodes) throw badRequest(`The hierarchy exceeds the maximum of ${this.maxNodes} nodes.`);
  }
}

/** A tree always shows the key and the parent of its nodes, even when `select` leaves them out. */
function withTreeColumns(prepared: PreparedRead, field: string): PreparedRead {
  const missing = [prepared.model.primaryKey, field].filter(
    (name) => !prepared.columns.some((column) => column.as === name),
  );
  return { ...prepared, columns: [...missing.map((name) => ({ column: name, as: name })), ...prepared.columns] };
}

function withoutFilters(tree: PreparedRead['tree']): PreparedRead['tree'] {
  return new Map(
    [...tree].map(([name, node]) => [name, { ...node, where: null, children: withoutFilters(node.children) }]),
  );
}

function byKey(model: ModelDefinition): (a: LoadedRecord, b: LoadedRecord) => number {
  return (a, b) => {
    const [left, right] = [a.values[model.primaryKey], b.values[model.primaryKey]];
    if (typeof left === 'number' && typeof right === 'number') return left - right;
    return keyOf(left) < keyOf(right) ? -1 : 1;
  };
}
