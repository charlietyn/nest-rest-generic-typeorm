import { relatedScope } from './ast.js';
import type { Direction, OrderHop, OrderTerm } from './ast.js';
import { assertQueryable } from './column-guard.js';
import type { CoreConfig } from './config.js';
import { badRequest } from './errors.js';
import { decodeList, decodeRecord } from './json-parameter.js';
import { crossesConnection } from './metadata.js';
import type { ModelDefinition } from './metadata.js';
import { deniedForOrdering, resolvePath } from './relation-paths.js';
import { isList, isRecord, text } from './values.js';

/**
 * `orderby`: list of `{column: direction}` objects. A dotted path orders by a
 * column of a related model through a scalar subquery.
 */
export function parseOrderBy(
  model: ModelDefinition,
  orderby: unknown,
  config: CoreConfig['filtering'],
  aliases: readonly string[] = [],
): OrderTerm[] {
  const terms: OrderTerm[] = [];
  for (const entry of decodeList(orderby, 'orderby', config.rejectInvalidJson)) {
    const element = typeof entry === 'string' ? decodeRecord(entry, 'orderby', config.rejectInvalidJson) : entry;
    if (!isRecord(element) && !isList(element)) continue;
    for (const [column, value] of Object.entries(element)) {
      const direction: Direction = text(value).toLowerCase() === 'desc' ? 'desc' : 'asc';
      terms.push(
        aliases.includes(column) ? { kind: 'metric', alias: column, direction } : term(model, column, direction, config),
      );
    }
  }
  return terms;
}

/** Appends the missing key columns so that ties, and therefore pages, are stable. */
export function withTieBreaker(model: ModelDefinition, order: readonly OrderTerm[]): OrderTerm[] {
  const ordered = new Set(order.map((item) => (item.kind === 'column' && !item.path ? item.column : '')));
  const direction = order.at(-1)?.direction ?? 'asc';
  const missing = model.keyColumns.filter((column) => !ordered.has(column));
  return [...order, ...missing.map((column): OrderTerm => ({ kind: 'column', column, direction }))];
}

function term(
  model: ModelDefinition,
  column: string,
  direction: Direction,
  config: CoreConfig['filtering'],
): OrderTerm {
  const segments = column.split('.');
  const first = segments[0] ?? '';
  if (segments.length === 1 || !Object.prototype.hasOwnProperty.call(model.relations, first)) {
    const resolved = assertQueryable(model, column, 'sort');
    return {
      kind: 'column',
      column: resolved.definition.name,
      ...(resolved.path ? { path: resolved.path } : {}),
      direction,
    };
  }
  const path = segments.slice(0, -1);
  if (path.length > config.maxDepth) {
    throw badRequest(`Maximum orderby relation depth (${config.maxDepth}) exceeded.`);
  }
  let current = model;
  const hops = resolvePath(model, path, config, deniedForOrdering).map((relation): OrderHop => {
    if (crossesConnection(current, relation)) {
      throw badRequest(`orderby: '${column}' crosses connections and cannot be ordered by the database.`);
    }
    current = relation.target();
    return { relation, where: relatedScope(relation) };
  });
  const resolved = assertQueryable(current, segments.at(-1) ?? '', 'sort');
  return { kind: 'relation', hops, column: resolved.definition.name, direction };
}
