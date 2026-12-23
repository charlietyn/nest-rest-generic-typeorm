import { aggregatesRequested, normalizeAggregates } from './aggregate-spec.js';
import type { CoreConfig } from './config.js';
import { decodeRecord, isTruthy, parseSelect } from './json-parameter.js';
import { isList, isRecord, snake } from './values.js';

/** Query language of a read, decoded only as far as every endpoint needs it. */
export interface ReadParams {
  relations?: unknown;
  /** Also narrows loaded relations with the relation filters of `oper`. */
  _nested?: boolean;
  /** Equality filters: `eq` merged with `attr`, which wins on a repeated key. */
  attr?: Record<string, unknown>;
  select?: string[];
  pagination?: unknown;
  orderby?: unknown;
  oper?: unknown;
  hierarchy?: unknown;
  aggregate?: unknown;
  with_aggregates?: unknown;
  groupby?: unknown;
  groupBy?: unknown;
  having?: unknown;
  distinct?: unknown;
  /** Set by application code, never read from the request. */
  cache?: boolean;
  cache_ttl?: number;
  columns?: unknown;
  filename?: string;
  /** Accepted for compatibility. As in RGC it changes nothing: trashed rows are never listed. */
  soft_delete?: unknown;
}

const AGGREGATE_KEYS = ['aggregate', 'with_aggregates', 'groupby', 'groupBy', 'having', 'distinct'] as const;

/** Merges query and body (body wins) into the parameters the services understand. */
export function readParams(
  query: unknown,
  body: unknown,
  config: Pick<CoreConfig, 'filtering' | 'aggregations'>,
  endpoint: 'resource' | 'relation' = 'resource',
): ReadParams {
  const raw = { ...expandBrackets(isRecord(query) ? query : {}), ...(isRecord(body) ? body : {}) };
  const payload = aggregatesRequested(raw) ? normalizeAggregates(raw, config) : raw;
  const params: ReadParams = {
    relations: payload['relations'] ?? null,
    _nested: isTruthy(payload['_nested']),
    attr: equalityOf(payload, config, endpoint),
    select: parseSelect(payload['select']),
    pagination: payload['pagination'] ?? null,
    orderby: payload['orderby'] ?? null,
    oper: payload['oper'] ?? null,
    hierarchy: payload['hierarchy'] ?? null,
    soft_delete: payload['soft_delete'] ?? null,
  };
  for (const key of AGGREGATE_KEYS) if (Object.prototype.hasOwnProperty.call(payload, key)) params[key] = payload[key];
  return params;
}

/**
 * PHP's `attr[status]=x`, `pagination[page]=2` and `columns[]=a`, for HTTP
 * layers whose query parser leaves the brackets in the name.
 */
export function expandBrackets(query: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const grouped = new Map<string, { list: unknown[]; map: Record<string, unknown> }>();
  for (const [name, value] of Object.entries(query)) {
    const [, base, key] = /^([^[\]]+)\[([^[\]]*)\]$/.exec(name) ?? [];
    if (base === undefined || key === undefined || key === '__proto__') {
      out[name] = value;
      continue;
    }
    const group = grouped.get(base) ?? { list: [], map: {} };
    grouped.set(base, group);
    if (key === '') group.list.push(...(isList(value) ? value : [value]));
    else group.map[key] = value;
  }
  for (const [base, { list, map }] of grouped) out[base] ??= list.length ? list : map;
  return out;
}

function equalityOf(
  payload: Readonly<Record<string, unknown>>,
  config: Pick<CoreConfig, 'filtering'>,
  endpoint: 'resource' | 'relation',
): Record<string, unknown> {
  const reject = config.filtering.rejectInvalidJson;
  // On its own, `eq` is reported as `attr` by resource endpoints: RGC decodes it under that name.
  const eq = endpoint === 'resource' && !('attr' in payload) ? 'attr' : 'eq';
  const merged = { ...decodeRecord(payload['eq'], eq, reject), ...decodeRecord(payload['attr'], 'attr', reject) };
  // Route parameters Laravel injects next to the filters.
  return Object.fromEntries(Object.entries(merged).filter(([key]) => key !== '_relation' && key !== '_scenario'));
}

/** Entity keys of a bulk body: `strtolower(MODEL)`, then `Str::snake(MODEL)`. */
export function entityKeys(modelKey: string): string[] {
  return modelKey === '' ? [] : [...new Set([modelKey.toLowerCase(), snake(modelKey)])];
}

export function findEntityKey(body: unknown, keys: readonly string[]): string | null {
  if (!isRecord(body)) return null;
  return keys.find((key) => Object.prototype.hasOwnProperty.call(body, key)) ?? null;
}

/** Ids of a bulk request: `{ids: [...]}`, `{<entity>: [...]}` or the list itself. */
export function resolveBulkIds(body: unknown, keys: readonly string[]): unknown[] {
  if (isList(body)) return body;
  if (!isRecord(body)) return body === null || body === undefined ? [] : [body];
  if (isList(body['ids'])) return body['ids'];
  const key = findEntityKey(body, keys);
  const listed = key === null ? undefined : body[key];
  return isList(listed) ? listed : Object.values(body);
}
