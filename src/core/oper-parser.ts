import { ALWAYS, join, relatedScope } from './ast.js';
import type { FilterNode } from './ast.js';
import { assertQueryable, isOwnColumn } from './column-guard.js';
import type { CoreConfig } from './config.js';
import { badRequest } from './errors.js';
import { decodeJson } from './json-parameter.js';
import type { ModelDefinition } from './metadata.js';
import { condition, decodeValue, parseOperator } from './operators.js';
import type { DecodedValue } from './operators.js';
import type { ConnectionRegistry, Dialect } from './ports.js';
import { allowedRelations, assertDeclaresRelations, deniedForFiltering, resolvePath } from './relation-paths.js';
import { isEmpty, isList, isRecord, phpType } from './values.js';

type Logic = 'and' | 'or';

const isLogic = (key: string): key is Logic => key === 'and' || key === 'or';

/** Conditions spent by one request across its main filter and every metric filter. */
export interface FilterBudget {
  conditions: number;
}

/** Turns `oper` and `attr` into a typed filter tree, resolved against the model's metadata. */
export class FilterParser {
  constructor(
    private readonly config: CoreConfig['filtering'],
    private readonly connections: ConnectionRegistry,
  ) {}

  /** Equality map: a list becomes IN, `null` becomes IS NULL. */
  parseAttr(model: ModelDefinition, attr: Readonly<Record<string, unknown>>): FilterNode | null {
    const dialect = this.dialect(model);
    return join(
      'and',
      Object.entries(attr).map(([name, raw]) => {
        const column = assertQueryable(model, name, 'filter');
        const value = attrValue(name, raw);
        return condition(column, Array.isArray(value) ? 'in' : 'eq', value, dialect);
      }),
    );
  }

  parseOper(model: ModelDefinition, oper: unknown, budget: FilterBudget = { conditions: 0 }): FilterNode | null {
    return this.apply(model, oper, 1, budget);
  }

  /** Top-level relation filters of an `oper`, used to narrow loaded relations (`_nested`). */
  relationFilters(oper: unknown): Record<string, unknown> {
    return Object.fromEntries(Object.entries(this.normalize(oper)).filter(([key]) => !isLogic(key)));
  }

  normalize(oper: unknown): Record<string, unknown> {
    if (isEmpty(oper)) return {};
    const decoded = decodeJson(oper, 'oper', this.config.rejectInvalidJson);
    if (isList(decoded)) return decoded.length ? { and: decoded } : {};
    if (!isRecord(decoded)) return {};
    for (const [key, value] of Object.entries(decoded)) if (isLogic(key)) assertGroup(key, value);
    return decoded;
  }

  private apply(model: ModelDefinition, oper: unknown, depth: number, budget: FilterBudget): FilterNode | null {
    this.assertDepth(depth);
    const entries = Object.entries(this.normalize(oper));
    const base = entries.filter(([key]) => isLogic(key));
    const relations = entries.filter(([key]) => !isLogic(key));
    for (const [key] of relations) this.assertFirstSegment(model, key);

    for (const [, value] of base) budget.conditions += this.countConditions(model, value);
    if (budget.conditions > this.config.maxConditions) {
      throw badRequest(`Maximum conditions (${this.config.maxConditions}) exceeded.`);
    }
    return join('and', [
      ...this.groups(model, base, depth, budget),
      ...relations.map(([path, value]) => this.relation(model, path, value, depth, budget)),
    ]);
  }

  /** `and`/`or` entries of one object; the caller joins them. */
  private groups(
    model: ModelDefinition,
    entries: readonly (readonly [string, unknown])[],
    depth: number,
    budget: FilterBudget,
  ): (FilterNode | null)[] {
    this.assertDepth(depth);
    return entries.map(([logic, value]) => {
      if (!isLogic(logic)) {
        throw badRequest(`Unsupported logical key '${logic}'. Only 'and' and 'or' are allowed.`);
      }
      assertGroup(logic, value);
      if (isList(value)) return join(logic, value.map((item) => this.item(model, item, logic, depth, budget)));
      return join(logic, this.groups(model, Object.entries(value as object), depth + 1, budget));
    });
  }

  private item(
    model: ModelDefinition,
    item: unknown,
    logic: Logic,
    depth: number,
    budget: FilterBudget,
  ): FilterNode | null {
    return isRecord(item) && Object.keys(item).length > 0
      ? this.node(model, item, logic, depth, budget)
      : this.conditionText(model, item, depth, budget);
  }

  /**
   * An object inside a list: a group (its keys take the list's boolean), a
   * relation node, or a mix of both (AND-ed).
   */
  private node(
    model: ModelDefinition,
    node: Record<string, unknown>,
    logic: Logic,
    depth: number,
    budget: FilterBudget,
  ): FilterNode | null {
    const entries = Object.entries(node);
    if (entries.every(([key]) => isLogic(key))) return join(logic, this.groups(model, entries, depth + 1, budget));
    const [only] = entries;
    if (entries.length === 1 && only) return this.relation(model, only[0], only[1], depth, budget);
    return join(
      'and',
      entries.flatMap(([key, value]) =>
        isLogic(key)
          ? this.groups(model, [[key, value]], depth + 1, budget)
          : [this.relation(model, key, value, depth + 1, budget)],
      ),
    );
  }

  private conditionText(
    model: ModelDefinition,
    item: unknown,
    depth: number,
    budget: FilterBudget,
  ): FilterNode | null {
    const [field, operatorText, value] = splitCondition(item);
    const operator = parseOperator(operatorText);
    const target = this.relationField(model, field);
    if (target) {
      return this.relation(model, target.path, { and: [`${target.column}|${operatorText}|${value}`] }, depth, budget);
    }
    const column = assertQueryable(model, field, 'filter');
    return condition(column, operator, decodeValue(value), this.dialect(model));
  }

  /** EXISTS over each hop, the filter applying to the last one. Every hop spends one level of depth. */
  private relation(
    model: ModelDefinition,
    path: string,
    oper: unknown,
    depth: number,
    budget: FilterBudget,
  ): FilterNode {
    const hops = resolvePath(model, path.split('.'), this.config, deniedForFiltering);
    const last = hops.at(-1)?.target() ?? model;
    let where = this.apply(last, oper, depth + hops.length, budget);
    for (const relation of [...hops].reverse()) {
      where = { kind: 'relation', relation, where: relatedScope(relation, where) };
    }
    return where ?? ALWAYS;
  }

  /** `relation.column` when the first segment is an allowed relation and not the model's own table. */
  private relationField(model: ModelDefinition, field: string): { path: string; column: string } | null {
    const name = field.trim();
    const dot = name.lastIndexOf('.');
    if (dot <= 0 || dot === name.length - 1 || name.includes('(') || name.includes('->')) return null;
    if (isOwnColumn(model, name)) return null;
    const path = name.slice(0, dot);
    const first = path.split('.', 1)[0] ?? '';
    return allowedRelations(model, this.config).includes(first) ? { path, column: name.slice(dot + 1) } : null;
  }

  private assertFirstSegment(model: ModelDefinition, key: string): void {
    const allowed = allowedRelations(model, this.config);
    if (!allowed.includes(key.split('.', 1)[0] ?? key)) {
      assertDeclaresRelations(model, this.config);
      throw badRequest(deniedForFiltering(key, model, allowed));
    }
  }

  /** Conditions on the model itself; those of a relation are counted when its own filter is parsed. */
  private countConditions(model: ModelDefinition, value: unknown): number {
    if (typeof value === 'string') {
      const field = value.split('|', 1)[0] ?? '';
      return value.includes('|') && this.relationField(model, field) ? 0 : 1;
    }
    if (isList(value)) return value.reduce<number>((total, item) => total + this.countConditions(model, item), 0);
    if (!isRecord(value)) return 1;
    return Object.entries(value).reduce(
      (total, [key, item]) => (isLogic(key) ? total + this.countConditions(model, item) : total),
      0,
    );
  }

  private assertDepth(depth: number): void {
    if (depth > this.config.maxDepth) {
      throw badRequest(`Maximum nesting depth (${this.config.maxDepth}) exceeded.`);
    }
  }

  private dialect(model: ModelDefinition): Dialect {
    return this.connections.describe(model.connection).dialect;
  }
}

function assertGroup(key: string, value: unknown): void {
  if (typeof value !== 'object' || value === null) {
    throw badRequest(`Logical operator '${key}' must have array value.`);
  }
}

function attrValue(name: string, raw: unknown): DecodedValue {
  const scalar = (value: unknown): DecodedValue => {
    if (value === null || value === undefined) return null;
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return value;
    if (typeof value === 'bigint' || value instanceof Date) return value;
    throw badRequest(`attr.${name}: requires scalar values.`);
  };
  if (isList(raw)) return raw.map(scalar);
  return isRecord(raw) ? Object.values(raw).map(scalar) : scalar(raw);
}

function splitCondition(item: unknown): [string, string, string] {
  if (typeof item !== 'string') {
    const type = phpType(item);
    throw badRequest(
      "Invalid condition format: expected a string like 'field|operator|value', " +
        `but received ${type}${type === 'array' ? ` (${phpJson(item)})` : ''}. ` +
        "An item of an 'and'/'or' list is a condition string ('status|=|active', or " +
        "'relation.field|operator|value' on an allowed relation), a group " +
        '({"or": ["a|=|1", "b|=|2"]}) or a relation node ({"user": {"and": ["email|ilike|%x%"]}}), e.g.: ' +
        '{"oper": {"or": ["action|ilike|%login%", {"user": {"or": ["email|ilike|%login%"]}}]}}.',
    );
  }
  const first = item.indexOf('|');
  const second = first < 0 ? -1 : item.indexOf('|', first + 1);
  if (second < 0) throw badRequest(`Invalid condition: '${item}'. Expected format 'field|operator|value'.`);
  return [item.slice(0, first), item.slice(first + 1, second), item.slice(second + 1)];
}

/** `json_encode` defaults: `{}` decoded by PHP is a list, slashes and non-ASCII are escaped. */
function phpJson(value: unknown): string {
  if (isEmpty(value)) return '[]';
  return JSON.stringify(value)
    .replace(/\//g, '\\/')
    .replace(/[\u0080-\uffff]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`);
}
