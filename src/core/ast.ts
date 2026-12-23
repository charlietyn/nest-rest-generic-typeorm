import type { ModelDefinition, RelationDefinition } from './metadata.js';
import type { Scalar } from './values.js';

export type FilterOperator =
  | 'eq'
  | 'ne'
  | 'lt'
  | 'lte'
  | 'gt'
  | 'gte'
  | 'like'
  | 'notLike'
  | 'ilike'
  | 'notIlike'
  /** Accent- and case-insensitive match; the value already carries its wildcards. */
  | 'ilikeUnaccent'
  | 'in'
  | 'notIn'
  | 'between'
  | 'notBetween'
  /** Compares the date part of the column. */
  | 'date'
  | 'notDate'
  | 'isNull'
  | 'isNotNull'
  | 'regexp'
  | 'notRegexp';

/**
 * One comparison on a column of the node's own model. `value` is a list for
 * `in`/`notIn` (never empty, never null inside) and `between`/`notBetween`
 * (exactly two), absent for the null checks and a non-null scalar otherwise.
 */
export interface ConditionNode {
  readonly kind: 'condition';
  readonly column: string;
  /** Path inside a JSON column (`meta->address->city`). */
  readonly path?: readonly string[];
  readonly operator: FilterOperator;
  readonly value?: Scalar | readonly Scalar[];
}

/** Children joined by one boolean, always parenthesised. Empty groups are never produced. */
export interface GroupNode {
  readonly kind: 'group';
  readonly boolean: 'and' | 'or';
  readonly children: readonly FilterNode[];
}

/** EXISTS over a relation of the same connection. */
export interface RelationNode {
  readonly kind: 'relation';
  readonly relation: RelationDefinition;
  /** Filter on the related model; includes its soft-delete and relation constraints. */
  readonly where: FilterNode | null;
}

/** Membership in a set of keys computed by the core (batched loads, cross-connection filters). */
export interface KeySetNode {
  readonly kind: 'keys';
  readonly column: string;
  readonly values: readonly unknown[];
}

export interface ConstantNode {
  readonly kind: 'constant';
  readonly value: boolean;
}

export type FilterNode = ConditionNode | GroupNode | RelationNode | KeySetNode | ConstantNode;

export type Direction = 'asc' | 'desc';

export interface ColumnOrder {
  readonly kind: 'column';
  readonly column: string;
  readonly path?: readonly string[];
  readonly direction: Direction;
}

/** One hop of an ordering path, with the filter that scopes the related rows. */
export interface OrderHop {
  readonly relation: RelationDefinition;
  readonly where: FilterNode | null;
}

/** Correlated scalar subquery limited to one row: no join, no duplicated parents. */
export interface RelationOrder {
  readonly kind: 'relation';
  readonly hops: readonly OrderHop[];
  readonly column: string;
  readonly direction: Direction;
}

export interface MetricOrder {
  readonly kind: 'metric';
  readonly alias: string;
  readonly direction: Direction;
}

export type OrderTerm = ColumnOrder | RelationOrder | MetricOrder;

export const ALWAYS: ConstantNode = { kind: 'constant', value: true };
export const NEVER: ConstantNode = { kind: 'constant', value: false };

/** Joins nodes, dropping empty ones and flattening a single child. */
export function join(boolean: 'and' | 'or', nodes: readonly (FilterNode | null | undefined)[]): FilterNode | null {
  const children = nodes.filter((node): node is FilterNode => node !== null && node !== undefined);
  if (children.length <= 1) return children[0] ?? null;
  return { kind: 'group', boolean, children };
}

export function equals(column: string, value: Scalar): FilterNode {
  return value === null ? isNull(column) : { kind: 'condition', column, operator: 'eq', value };
}

export function isNull(column: string): FilterNode {
  return { kind: 'condition', column, operator: 'isNull' };
}

export function keysIn(column: string, values: readonly unknown[]): FilterNode {
  return values.length ? { kind: 'keys', column, values } : NEVER;
}

/** Trashed rows are always excluded by an explicit node; adapters add no implicit scope. */
export function notTrashed(model: ModelDefinition): FilterNode | null {
  return model.softDeleteColumn === undefined ? null : isNull(model.softDeleteColumn);
}

/** Everything that scopes the rows a relation can reach, plus an optional filter. */
export function relatedScope(relation: RelationDefinition, where: FilterNode | null = null): FilterNode | null {
  const constraints = Object.entries(relation.constraints ?? {}).map(([column, value]) => equals(column, value));
  return join('and', [...constraints, notTrashed(relation.target()), where]);
}
