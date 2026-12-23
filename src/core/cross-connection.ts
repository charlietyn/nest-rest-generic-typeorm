import { join, keysIn } from './ast.js';
import type { FilterNode, RelationNode } from './ast.js';
import type { CoreConfig } from './config.js';
import { badRequest } from './errors.js';
import { crossesConnection } from './metadata.js';
import type { ModelDefinition, RelationDefinition } from './metadata.js';
import type { OrmAdapter, TransactionHandle } from './ports.js';
import { chunk, uniqueKeys } from './values.js';

/** The transaction when it belongs to that connection; other connections read outside it. */
export function transactionFor(tx: TransactionHandle | undefined, connection: string): TransactionHandle | undefined {
  return tx?.connection === connection ? tx : undefined;
}

/**
 * Replaces relation filters that leave the model's connection with the set of
 * local keys they match, so the database still filters before counting and
 * paging. The set is bounded: past the limit the request fails, it is never
 * truncated.
 *
 * Reads on two connections are not one snapshot. A row committed between both
 * reads may be missed or included.
 */
export class CrossConnectionPlanner {
  constructor(
    private readonly adapter: Pick<OrmAdapter, 'reads' | 'pivots' | 'connections'>,
    private readonly config: Pick<CoreConfig, 'crossConnection' | 'relations'>,
  ) {}

  async resolve(model: ModelDefinition, node: FilterNode | null, tx?: TransactionHandle): Promise<FilterNode | null> {
    if (node === null) return null;
    if (node.kind === 'group') {
      const children: (FilterNode | null)[] = [];
      for (const child of node.children) children.push(await this.resolve(model, child, tx));
      return join(node.boolean, children);
    }
    return node.kind === 'relation' ? this.relation(model, node, tx) : node;
  }

  private async relation(model: ModelDefinition, node: RelationNode, tx?: TransactionHandle): Promise<FilterNode> {
    const { relation } = node;
    const target = relation.target();
    const where = await this.resolve(target, node.where, tx);
    if (!crossesConnection(model, relation)) return { ...node, where };

    const limit = this.limit(relation, [model.connection, target.connection, relation.pivot?.connection]);
    const rows = await this.adapter.reads.find(
      {
        model: target,
        columns: [{ column: relation.foreignKey, as: relation.foreignKey }],
        where,
        order: [{ kind: 'column', column: relation.foreignKey, direction: 'asc' }],
        distinct: true,
        limit: limit + 1,
      },
      transactionFor(tx, target.connection),
    );
    const related = uniqueKeys(rows.map((row) => row[relation.foreignKey]));
    assertWithin(relation, related, limit);
    const keys = relation.pivot ? await this.parents(relation, relation.pivot.connection, related, limit, tx) : related;
    return keysIn(relation.localKey, keys);
  }

  private async parents(
    relation: RelationDefinition,
    connection: string,
    related: readonly unknown[],
    limit: number,
    tx?: TransactionHandle,
  ): Promise<unknown[]> {
    let parents: unknown[] = [];
    for (const relatedKeys of chunk(related, this.config.relations.batchSize)) {
      // A parent may appear once per related key, so rows are not the limit: distinct parents are.
      const links = await this.adapter.pivots.links(relation, { relatedKeys }, transactionFor(tx, connection));
      parents = uniqueKeys([...parents, ...links.map((link) => link.parentKey)]);
      assertWithin(relation, parents, limit);
    }
    return parents;
  }

  private limit(relation: RelationDefinition, connections: readonly (string | undefined)[]): number {
    const parameters = connections
      .filter((name): name is string => name !== undefined)
      .map((name) => this.adapter.connections.describe(name).maxParameters)
      .filter((value): value is number => value !== undefined)
      // Leave room for the rest of the statement.
      .map((value) => Math.max(1, value - Math.min(200, Math.floor(value / 2))));
    const limit = Math.min(this.config.crossConnection.maxKeys, ...parameters);
    if (limit < 1) {
      throw badRequest(`Relation '${relation.name}' crosses connections and cannot be used to filter.`);
    }
    return limit;
  }
}

function assertWithin(relation: RelationDefinition, keys: readonly unknown[], limit: number): void {
  if (keys.length <= limit) return;
  throw badRequest(
    `The filter on relation '${relation.name}' crosses connections and matches more than ${limit} records; narrow it.`,
  );
}
