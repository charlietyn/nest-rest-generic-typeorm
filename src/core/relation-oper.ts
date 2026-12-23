import { join } from './ast.js';
import type { FilterNode } from './ast.js';
import { assertQueryable } from './column-guard.js';
import type { CoreConfig } from './config.js';
import { badRequest } from './errors.js';
import { decodeJson } from './json-parameter.js';
import type { ModelDefinition } from './metadata.js';
import type { FilterBudget } from './oper-parser.js';
import { condition, parseOperator } from './operators.js';
import type { Dialect } from './ports.js';
import { isEmpty, isList, isRecord } from './values.js';

const CONDITION = /^([a-zA-Z_][a-zA-Z0-9_.]*)\s+(.+)$/s;
const NULL_CHECK = /^(not\s+null|null)$/i;
const OPERATION = /^(not\s+between|not\s+in|not\s+ilike|not\s+like|between|in|ilike|like|!=|>=|<=|>|<|=)\s+(.+)$/is;

/**
 * `oper` of relation endpoints: lists of space-separated conditions
 * (`"price between 1,5"`). RGC skips what it cannot read and returns unfiltered
 * rows; here every unreadable condition is a 400.
 */
export function parseRelationOper(
  model: ModelDefinition,
  oper: unknown,
  dialect: Dialect,
  config: CoreConfig['filtering'],
  budget: FilterBudget,
): FilterNode | null {
  const decoded = decodeJson(oper, 'oper', config.rejectInvalidJson);
  if (isEmpty(decoded)) return null;
  if (!isRecord(decoded)) throw badRequest('oper: relation endpoints require and/or condition lists.');
  return join(
    'and',
    Object.entries(decoded).map(([logic, conditions]) => {
      if ((logic !== 'and' && logic !== 'or') || !isList(conditions)) {
        throw badRequest('oper: relation endpoints require and/or condition lists.');
      }
      budget.conditions += conditions.length;
      if (budget.conditions > config.maxConditions) {
        throw badRequest(`Maximum conditions (${config.maxConditions}) exceeded.`);
      }
      return join(logic, conditions.map((item) => parseCondition(model, item, dialect)));
    }),
  );
}

function parseCondition(model: ModelDefinition, item: unknown, dialect: Dialect): FilterNode {
  const match = typeof item === 'string' ? CONDITION.exec(item.trim()) : null;
  const [, field, rest] = match ?? [];
  if (field === undefined || rest === undefined) throw badRequest('oper: expected a space-separated condition.');
  const check = NULL_CHECK.exec(rest)?.[1];
  const [, name, operand = ''] = OPERATION.exec(rest) ?? [];
  const spelled = check ?? name;
  if (spelled === undefined) throw badRequest('oper: unsupported operator or missing value.');
  const operator = parseOperator(spelled.toLowerCase().replace(/\s+/g, ' '));
  const column = assertQueryable(model, field, 'filter');
  switch (operator) {
    case 'isNull':
    case 'isNotNull':
      return condition(column, operator, null, dialect);
    case 'between':
    case 'notBetween': {
      const range = split(operand);
      if (range.length !== 2) throw badRequest('oper: between requires two values.');
      return condition(column, operator, range, dialect);
    }
    case 'in':
    case 'notIn':
      return condition(column, operator, split(operand.replace(/^[[\s]+|[\]\s]+$/g, '')), dialect);
    case 'like':
    case 'notLike':
    case 'ilike':
    case 'notIlike':
      return condition(column, operator, operand.includes('%') ? operand.trim() : `%${operand.trim()}%`, dialect);
    default:
      return condition(column, operator, operand.trim(), dialect);
  }
}

function split(value: string): string[] {
  return value.split(',').map((item) => item.trim());
}
