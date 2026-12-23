import type { CoreConfig } from './config.js';
import { badRequest } from './errors.js';
import { parseSelect } from './json-parameter.js';
import type { AggregateFunction } from './metadata.js';
import { isEmpty, isList, isRecord } from './values.js';

export interface AggregateSpec {
  readonly function: AggregateFunction;
  readonly column: string;
  readonly as: string;
}

export interface RelationAggregateSpec extends AggregateSpec {
  readonly relation: string;
  readonly attr: Readonly<Record<string, unknown>>;
  readonly oper: unknown;
}

export interface AggregateRequest {
  readonly aggregate?: readonly AggregateSpec[];
  readonly withAggregates?: readonly RelationAggregateSpec[];
}

type Params = Readonly<Record<string, unknown>>;
type Limits = Pick<CoreConfig, 'aggregations' | 'filtering'>;

const FUNCTIONS: readonly string[] = ['count', 'sum', 'avg', 'min', 'max'];
const IDENTIFIER = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
const FIELD = /^[a-zA-Z_][a-zA-Z0-9_]*(\.[a-zA-Z_][a-zA-Z0-9_]*)?$/;
const FIELD_PATH = /^[a-zA-Z_][a-zA-Z0-9_]*(?:\.[a-zA-Z_][a-zA-Z0-9_]*)*$/;
const SINGLE_RELATION = /^[a-zA-Z_][a-zA-Z0-9_.]*(?::[a-zA-Z0-9_,*]+)?$/;
const RESERVED = ['data', 'pivot', 'aggregate'];

const has = (params: Params, key: string): boolean => Object.prototype.hasOwnProperty.call(params, key);

export function aggregatesRequested(params: Params): boolean {
  return has(params, 'aggregate') || has(params, 'with_aggregates');
}

export function rejectAggregates(params: Params, context: string): void {
  if (aggregatesRequested(params)) {
    throw badRequest(`Aggregations are not supported in ${context}; use a list endpoint.`);
  }
}

/**
 * Validates an aggregation request strictly and returns the parameters with
 * every structured option decoded.
 */
export function normalizeAggregates(params: Params, limits: Limits): Record<string, unknown> {
  if (!aggregatesRequested(params)) return { ...params };
  for (const unsupported of ['groupby', 'groupBy', 'having', 'distinct']) {
    if (has(params, unsupported)) fail(unsupported, 'is not supported with aggregations');
  }
  if (has(params, 'aggregate') && has(params, 'with_aggregates')) {
    fail('aggregate', 'cannot be combined with with_aggregates');
  }
  const key = has(params, 'aggregate') ? 'aggregate' : 'with_aggregates';
  const specs = parseSpecs(params[key], key, limits);
  const out: Record<string, unknown> = { ...params, [key]: specs };

  for (const option of ['attr', 'eq', 'oper', 'orderby', 'pagination', 'relations']) {
    const value = out[option];
    if (value === undefined || value === null) continue;
    const single =
      option === 'relations' && key === 'with_aggregates' && typeof value === 'string' && SINGLE_RELATION.test(value);
    out[option] = single ? [value] : structure(value, option);
  }
  if (out['select'] !== undefined && out['select'] !== null) out['select'] = parseSelect(out['select']);
  assertCompatible(out, key, specs);

  const counter = { conditions: 0 };
  checkFilters(out, '', counter, limits);
  specs.forEach((spec, index) => checkFilters({ ...spec }, `${key}.${index}.`, counter, limits));
  if (counter.conditions > limits.filtering.maxConditions) fail(key, 'exceeds the total filter condition limit');
  return out;
}

/** Typed view of already normalised parameters. */
export function aggregateRequest(params: Params): AggregateRequest {
  if (has(params, 'aggregate')) return { aggregate: params['aggregate'] as AggregateSpec[] };
  if (has(params, 'with_aggregates')) return { withAggregates: params['with_aggregates'] as RelationAggregateSpec[] };
  return {};
}

function parseSpecs(value: unknown, key: string, limits: Limits): AggregateSpec[] {
  const specs = structure(value, key);
  if (!isList(specs) || specs.length === 0) return fail(key, 'must be a non-empty list');
  if (specs.length > limits.aggregations.maxMetrics) fail(key, 'exceeds the maximum number of metrics');
  const aliases = new Set<string>();
  return specs.map((spec, index) => parseSpec(spec, `${key}.${index}`, key === 'with_aggregates', aliases));
}

function parseSpec(spec: unknown, path: string, related: boolean, aliases: Set<string>): AggregateSpec {
  const allowed = ['function', 'column', 'as', ...(related ? ['relation', 'attr', 'oper'] : [])];
  if (!isRecord(spec) || Object.keys(spec).some((option) => !allowed.includes(option))) {
    return fail(path, 'must be an object containing only supported options');
  }
  if (typeof spec['function'] !== 'string') return fail(`${path}.function`, 'is required');
  const name = spec['function'].toLowerCase();
  if (!FUNCTIONS.includes(name)) fail(`${path}.function`, 'is not supported');
  const column =
    spec['column'] === '*' && name === 'count' ? '*' : identifier(spec['column'], `${path}.column`);
  const as = identifier(spec['as'], `${path}.as`);
  const alias = as.toLowerCase();
  if (alias.length > 63 || alias.startsWith('laravel_') || RESERVED.includes(alias) || aliases.has(alias)) {
    fail(`${path}.as`, 'must be unique, non-reserved and at most 63 characters');
  }
  aliases.add(alias);
  const base: AggregateSpec = { function: name as AggregateFunction, column, as };
  if (!related) return base;
  const relation: RelationAggregateSpec = {
    ...base,
    relation: identifier(spec['relation'], `${path}.relation`),
    attr: has(spec, 'attr') ? { ...structure(spec['attr'], `${path}.attr`) } : {},
    oper: has(spec, 'oper') ? structure(spec['oper'], `${path}.oper`) : {},
  };
  return relation;
}

function assertCompatible(params: Params, key: string, specs: readonly AggregateSpec[]): void {
  if (!isEmpty(params['hierarchy'])) fail('hierarchy', 'cannot be combined with aggregations');
  if (key === 'aggregate') {
    for (const option of ['relations', 'orderby', 'pagination']) {
      if (!isEmpty(params[option])) fail(option, 'cannot be combined with aggregate');
    }
    const select = params['select'];
    if (isList(select) && !(select.length === 1 && select[0] === '*')) {
      fail('select', 'cannot select records in aggregate mode');
    }
  }
  const pagination = params['pagination'];
  if (!isRecord(pagination) || pagination['infinity'] !== true) return;
  const aliases = new Set(specs.map((spec) => spec.as.toLowerCase()));
  const orderby = params['orderby'];
  for (const entry of isRecord(orderby) || isList(orderby) ? Object.values(orderby) : []) {
    if (isRecord(entry) && Object.keys(entry).some((column) => aliases.has(column.toLowerCase()))) {
      fail('orderby', 'cursor pagination cannot order by aggregate aliases');
    }
  }
}

function checkFilters(params: Params, path: string, counter: { conditions: number }, limits: Limits): void {
  for (const key of ['attr', 'eq']) {
    const filter = params[key];
    if (!isRecord(filter) && !isList(filter)) continue;
    for (const [field, value] of Object.entries(filter)) {
      if (isList(filter) || !FIELD.test(field)) fail(path + key, 'contains an invalid field');
      const items: unknown[] = isRecord(value) ? Object.values(value) : isList(value) ? value : [value];
      if (items.some((item) => typeof item === 'object' && item !== null)) {
        fail(`${path}${key}.${field}`, 'requires scalar values');
      }
      counter.conditions += 1;
    }
  }
  checkConditions(params['oper'] ?? {}, `${path}oper`, counter, 0, limits);
}

function checkConditions(
  node: unknown,
  path: string,
  counter: { conditions: number },
  depth: number,
  limits: Limits,
): void {
  if (depth > limits.filtering.maxDepth) fail(path, 'exceeds maximum filter depth');
  if (!isRecord(node) && !isList(node)) return;
  for (const [key, value] of Object.entries(node)) {
    if (isList(node) && typeof value === 'string') {
      const field = (value.includes('|') ? value.split('|', 1)[0] : value.split(/\s+/, 1)[0]) ?? '';
      if (!FIELD_PATH.test(field)) fail(path, 'contains an invalid condition field');
      counter.conditions += 1;
    } else if (isRecord(value) || isList(value)) {
      const hops = isRecord(node) && key !== 'and' && key !== 'or' ? key.split('.').length : 1;
      checkConditions(value, `${path}.${key}`, counter, depth + hops, limits);
    } else {
      fail(path, 'contains an invalid filter node');
    }
  }
}

function structure(value: unknown, path: string): Record<string, unknown> | unknown[] {
  let decoded = value;
  if (typeof value === 'string') {
    try {
      decoded = JSON.parse(value) as unknown;
    } catch {
      return fail(path, 'contains invalid JSON');
    }
  }
  return isRecord(decoded) || isList(decoded) ? decoded : fail(path, 'must be an array or object');
}

function identifier(value: unknown, path: string): string {
  return typeof value === 'string' && IDENTIFIER.test(value) ? value : fail(path, 'must be a simple identifier');
}

function fail(path: string, message: string): never {
  throw badRequest(`${path}: ${message}.`);
}
