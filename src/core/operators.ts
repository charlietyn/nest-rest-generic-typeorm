import { NEVER } from './ast.js';
import type { ConditionNode, FilterNode, FilterOperator } from './ast.js';
import type { ResolvedColumn } from './column-guard.js';
import { badRequest } from './errors.js';
import { findColumn } from './metadata.js';
import type { ColumnType, ModelDefinition } from './metadata.js';
import type { Dialect } from './ports.js';
import { isNumeric, text, toNumber } from './values.js';
import type { Scalar } from './values.js';

/** Accepted spellings. The check is case-sensitive, as in RGC. */
const OPERATORS: Readonly<Record<string, FilterOperator>> = {
  '=': 'eq',
  '!=': 'ne',
  '<>': 'ne',
  '<': 'lt',
  '>': 'gt',
  '<=': 'lte',
  '>=': 'gte',
  like: 'like',
  'not like': 'notLike',
  ilike: 'ilike',
  ilikeu: 'ilikeUnaccent',
  'not ilike': 'notIlike',
  in: 'in',
  'not in': 'notIn',
  notin: 'notIn',
  between: 'between',
  'not between': 'notBetween',
  notbetween: 'notBetween',
  date: 'date',
  'not date': 'notDate',
  notdate: 'notDate',
  null: 'isNull',
  'not null': 'isNotNull',
  notnull: 'isNotNull',
  regexp: 'regexp',
  'not regexp': 'notRegexp',
};

export function parseOperator(operator: string): FilterOperator {
  const parsed = Object.prototype.hasOwnProperty.call(OPERATORS, operator) ? OPERATORS[operator] : undefined;
  if (!parsed) throw badRequest(`The ${operator} value is not a valid operator.`);
  return parsed;
}

export type DecodedValue = Scalar | DecodedValue[];

/** Text of a condition value: commas split, `null`/`true`/`false` are literals, numbers are numbers. */
export function decodeValue(value: string): DecodedValue {
  const trimmed = value.trim();
  if (trimmed.includes(',')) return trimmed.split(',').map(decodeValue);
  switch (trimmed.toLowerCase()) {
    case 'null':
      return null;
    case 'true':
      return true;
    case 'false':
      return false;
    default:
      return isNumeric(trimmed) ? toNumber(trimmed) : trimmed;
  }
}

/** Laravel binds the first element when a scalar comparison receives a list. */
function head(value: DecodedValue): Scalar {
  let current = value;
  while (Array.isArray(current)) current = current[0] ?? null;
  return current;
}

function listOf(value: DecodedValue): Scalar[] {
  if (Array.isArray(value)) return value.map(head);
  return value === null ? [] : [value];
}

/** Aligns the value with the column so typed drivers compare like Laravel's text bindings do. */
function coerce(value: Scalar, type: ColumnType): Scalar {
  if (type === 'string' || type === 'uuid') {
    if (typeof value === 'boolean') return value ? '1' : '0';
    return value === null || value instanceof Date ? value : text(value);
  }
  if (type === 'boolean') {
    if (value === 1 || value === '1' || value === 'true') return true;
    if (value === 0 || value === '0' || value === 'false') return false;
  }
  if (type === 'integer' || type === 'decimal') {
    if (typeof value === 'boolean') return value ? 1 : 0;
    if (type === 'integer' && typeof value === 'string' && isNumeric(value)) return toNumber(value);
  }
  return value;
}

/** A record id as its key column expects it: `"7"` from a URL becomes `7`. */
export function keyValue(model: ModelDefinition, column: string, id: unknown): Scalar {
  if (typeof id !== 'string' && typeof id !== 'number' && typeof id !== 'bigint') {
    throw badRequest('The record id must be a string or a number.');
  }
  return coerce(id, findColumn(model, column)?.type ?? 'unknown');
}

/** Builds the condition with its value normalised, so adapters receive one shape per operator. */
export function condition(
  column: ResolvedColumn,
  operator: FilterOperator,
  value: DecodedValue,
  dialect: Dialect,
): FilterNode {
  // A value inside a JSON document has no declared type.
  const type = column.path ? 'unknown' : column.definition.type;
  const node = (op: FilterOperator, operand?: Scalar | Scalar[]): ConditionNode => ({
    kind: 'condition',
    column: column.definition.name,
    ...(column.path ? { path: column.path } : {}),
    operator: op,
    ...(operand === undefined ? {} : { value: operand }),
  });

  switch (operator) {
    case 'isNull':
    case 'isNotNull':
      return node(operator);
    case 'in':
    case 'notIn': {
      const list = listOf(value);
      const present = list.filter((item) => item !== null).map((item) => coerce(item, type));
      if (operator === 'in') return present.length ? node('in', present) : NEVER;
      // `x NOT IN (..., NULL)` is never true in SQL.
      if (present.length !== list.length) return NEVER;
      return present.length ? node('notIn', present) : { kind: 'constant', value: true };
    }
    case 'between':
    case 'notBetween': {
      if (!Array.isArray(value) || value.length !== 2) {
        throw badRequest("The 'between' operator requires exactly two values.");
      }
      const range = value.map((item) => coerce(head(item), type));
      return range.includes(null) ? NEVER : node(operator, range);
    }
    default:
      return scalarCondition(node, operator, head(value), type, dialect);
  }
}

function scalarCondition(
  node: (operator: FilterOperator, value?: Scalar) => ConditionNode,
  operator: FilterOperator,
  value: Scalar,
  type: ColumnType,
  dialect: Dialect,
): FilterNode {
  if (value === null) {
    if (operator === 'eq') return node('isNull');
    if (operator === 'ne') return node('isNotNull');
    if (operator === 'date' || operator === 'notDate') return NEVER;
    throw badRequest('Illegal operator and value combination.');
  }
  switch (operator) {
    case 'like':
    case 'notLike':
    case 'ilike':
    case 'notIlike':
      return node(operator, text(value));
    case 'ilikeUnaccent':
      return node(operator, `%${text(value)}%`);
    case 'date':
    case 'notDate':
      return node(operator, text(value).replace(/^(\d{4}-\d{2}-\d{2})[T ].*$/, '$1'));
    case 'regexp':
    case 'notRegexp':
      assertRegexp(dialect);
      return node(operator, text(value));
    default:
      return node(operator, coerce(value, type));
  }
}

function assertRegexp(dialect: Dialect): void {
  if (dialect !== 'sqlite' && dialect !== 'mssql') return;
  const driver = dialect === 'mssql' ? 'sqlsrv' : 'sqlite';
  throw badRequest(`The regexp operator is not supported on the ${driver} driver.`);
}
