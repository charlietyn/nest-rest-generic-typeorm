import { badRequest } from './errors.js';
import { qualifiedName } from './metadata.js';
import type { ModelDefinition } from './metadata.js';
import { parsePagination } from './pagination.js';
import type { CoreConfig } from './config.js';
import { isEmpty, isRecord, keyOf, text } from './values.js';
import type { Row } from './values.js';

export const LIST_MODES = ['match_only', 'with_ancestors', 'with_descendants', 'full_branch', 'root_filter'] as const;
export const SHOW_MODES = ['node_only', 'with_descendants', 'with_ancestors', 'full_branch'] as const;
export type ListMode = (typeof LIST_MODES)[number];
export type ShowMode = (typeof SHOW_MODES)[number];

export interface HierarchyOptions<Mode extends string> {
  readonly childrenKey: string;
  readonly maxDepth: number | null;
  readonly mode: Mode;
  readonly includeEmptyChildren: boolean;
}

/** A node ready for output with the keys the tree is built from. */
export interface TreeNode {
  readonly id: unknown;
  readonly parent: unknown;
  readonly data: Row;
}

export function hierarchyFieldOf(model: ModelDefinition, operation: 'listing' | 'show'): string {
  // A parent column can only point to a single-column key.
  if (model.hierarchyField !== undefined && model.keyColumns.length === 1) return model.hierarchyField;
  throw badRequest(
    `Model ${qualifiedName(model)} does not support hierarchical ${operation}. ` +
      'Define const HIERARCHY_FIELD_ID to enable this feature.',
  );
}

/** `null` means the request asks for no tree and the flat answer applies. */
export function parseListHierarchy(value: unknown): HierarchyOptions<ListMode> | null {
  const options = decode(value);
  if (!options) return null;
  const mode = options['filter_mode'] ?? 'match_only';
  if (!isOneOf(mode, LIST_MODES)) {
    throw badRequest(`Invalid hierarchy filter_mode '${text(mode)}'. Valid modes: ${LIST_MODES.join(', ')}`);
  }
  return { ...common(options), mode };
}

export function parseShowHierarchy(value: unknown): HierarchyOptions<ShowMode> | null {
  const options = decode(value);
  if (!options) return null;
  const mode = options['mode'] ?? 'with_descendants';
  if (!isOneOf(mode, SHOW_MODES)) {
    throw badRequest(`Invalid hierarchy mode '${text(mode)}'. Valid modes for show: ${SHOW_MODES.join(', ')}`);
  }
  return { ...common(options), mode };
}

function decode(value: unknown): Record<string, unknown> | null {
  if (isEmpty(value)) return null;
  let decoded = value;
  if (typeof value === 'string') {
    if (value === 'true' || value === '1') return {};
    try {
      decoded = JSON.parse(value) as unknown;
    } catch {
      return null;
    }
  }
  if (decoded === true || Array.isArray(decoded)) return {};
  if (!isRecord(decoded)) return null;
  const enabled = decoded['enabled'];
  return enabled !== undefined && enabled !== null && isEmpty(enabled) ? null : decoded;
}

function common(options: Record<string, unknown>): Omit<HierarchyOptions<string>, 'mode'> {
  const maxDepth = options['max_depth'] ?? null;
  if (maxDepth !== null && (typeof maxDepth !== 'number' || !Number.isInteger(maxDepth) || maxDepth < 1)) {
    throw badRequest('Hierarchy max_depth must be a positive integer or null.');
  }
  const childrenKey = options['children_key'] ?? 'children';
  if (typeof childrenKey !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(childrenKey)) {
    throw badRequest('Hierarchy children_key must be a simple identifier.');
  }
  const includeEmpty = options['include_empty_children'];
  return { childrenKey, maxDepth, includeEmptyChildren: includeEmpty === undefined || !isEmpty(includeEmpty) };
}

function isOneOf<const T extends readonly string[]>(value: unknown, options: T): value is T[number] {
  return typeof value === 'string' && options.includes(value);
}

/**
 * Nests nodes under their parent. A node whose parent is absent is a root. The
 * members of a cycle would have no root: the first one becomes it, so no row is
 * lost and no link is followed twice.
 */
export function buildTree(nodes: readonly TreeNode[], options: Omit<HierarchyOptions<string>, 'mode'>): Row[] {
  const byId = new Map(nodes.map((node) => [keyOf(node.id), node]));
  const children = new Map<string, TreeNode[]>();
  const roots: TreeNode[] = [];
  for (const node of byId.values()) {
    const parent = node.parent === null || node.parent === undefined ? undefined : keyOf(node.parent);
    if (parent === undefined || !byId.has(parent)) roots.push(node);
    else children.set(parent, [...(children.get(parent) ?? []), node]);
  }
  const visited = new Set<string>();
  const render = (node: TreeNode, depth: number): Row => {
    visited.add(keyOf(node.id));
    const below = (children.get(keyOf(node.id)) ?? []).filter((child) => !visited.has(keyOf(child.id)));
    for (const child of below) visited.add(keyOf(child.id));
    // Nodes under the limit are still marked as visited: they are cut, not orphaned.
    const rendered = below.map((child) => render(child, depth + 1));
    const kept = options.maxDepth !== null && depth >= options.maxDepth ? [] : rendered;
    return kept.length || options.includeEmptyChildren ? { ...node.data, [options.childrenKey]: kept } : node.data;
  };
  const tree = new Map(roots.map((root) => [root, render(root, 0)]));
  for (const node of byId.values()) if (!visited.has(keyOf(node.id))) tree.set(node, render(node, 0));
  // The roots keep the requested order, those taken from a cycle included.
  return [...byId.values()].map((node) => tree.get(node)).filter((root) => root !== undefined);
}

export function findNode(tree: readonly Row[], id: unknown, primaryKey: string, childrenKey: string): Row | null {
  const pending = [...tree];
  for (let node = pending.shift(); node; node = pending.shift()) {
    if (keyOf(node[primaryKey]) === keyOf(id)) return node;
    const below = node[childrenKey];
    if (Array.isArray(below)) pending.push(...(below as Row[]));
  }
  return null;
}

/** Pages the roots of a tree; the envelope is the short one RGC builds by hand. */
export function paginateRoots(
  tree: readonly Row[],
  pagination: unknown,
  perPage: number,
  config: CoreConfig['filtering'],
): Row {
  const request = parsePagination(pagination ?? {}, perPage, config) ?? {
    mode: 'page',
    page: 1,
    size: Math.min(perPage, config.maxPageSize ?? perPage),
  };
  const total = tree.length;
  if (request.mode === 'cursor') {
    const start = decodeIndex(request.cursor);
    const next = start + request.size;
    const more = next < total;
    return {
      data: tree.slice(start, next),
      next_cursor: more ? Buffer.from(JSON.stringify({ index: next })).toString('base64') : null,
      has_more: more,
    };
  }
  const { page, size } = request;
  const offset = (page - 1) * size;
  return {
    current_page: page,
    data: tree.slice(offset, offset + size),
    per_page: size,
    total,
    last_page: Math.ceil(total / size),
    from: total > 0 ? offset + 1 : null,
    to: total > 0 ? Math.min(offset + size, total) : null,
  };
}

function decodeIndex(cursor: unknown): number {
  if (typeof cursor !== 'string') return 0;
  try {
    const decoded: unknown = JSON.parse(Buffer.from(cursor, 'base64').toString('utf8'));
    const index = isRecord(decoded) ? decoded['index'] : 0;
    return typeof index === 'number' && Number.isInteger(index) && index > 0 ? index : 0;
  } catch {
    return 0;
  }
}
