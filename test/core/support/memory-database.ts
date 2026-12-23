import type { ConditionNode, FilterNode, OrderTerm } from '../../../src/core/ast.js';
import type { ColumnType, ModelDefinition, RelationDefinition } from '../../../src/core/metadata.js';
import type { Row, Scalar } from '../../../src/core/values.js';
import { isNumeric, keyOf, text } from '../../../src/core/values.js';

/** What the engine enforces on a table, beyond its columns. */
export interface TableConstraints {
  unique?: readonly (readonly string[])[];
  required?: readonly string[];
  defaults?: Readonly<Row>;
  checks?: Readonly<Record<string, (value: unknown) => boolean>>;
  /** Column → table it references by `id`, on the same connection. */
  references?: Readonly<Record<string, string>>;
}

export interface MemoryTable {
  rows: Row[];
  nextId: number;
}

/** Fails like the `pg` driver does, stored values included: they must not reach a client. */
export class FakePostgresError extends Error {
  readonly severity = 'ERROR';
  constructor(
    readonly code: string,
    message: string,
    readonly detail?: string,
    readonly column?: string,
  ) {
    super(message);
  }
}

/** Tables of every connection, plus the evaluation of the core's filter and order trees. */
export class MemoryDatabase {
  private tables = new Map<string, MemoryTable>();
  private readonly collator = new Intl.Collator('en');

  table(connection: string, name: string): MemoryTable {
    const key = `${connection}.${name}`;
    let table = this.tables.get(key);
    if (!table) this.tables.set(key, (table = { rows: [], nextId: 1 }));
    return table;
  }

  rowsOf(model: ModelDefinition): Row[] {
    return this.table(model.connection, model.table).rows;
  }

  snapshot(): () => void {
    const saved = new Map([...this.tables].map(([key, table]) => [key, structuredClone(table)]));
    return () => {
      this.tables = saved;
    };
  }

  // ── Filters ─────────────────────────────────────────────────────────────────

  /** SQL's UNKNOWN needs no third value: the tree has no negation above a comparison. */
  matches(model: ModelDefinition, row: Row, node: FilterNode | null): boolean {
    if (node === null) return true;
    switch (node.kind) {
      case 'constant':
        return node.value;
      case 'group':
        return node.boolean === 'and'
          ? node.children.every((child) => this.matches(model, row, child))
          : node.children.some((child) => this.matches(model, row, child));
      case 'keys': {
        const type = typeOf(model, node.column);
        const value = row[node.column];
        return value !== null && node.values.some((key) => keyOf(operand(key as Scalar, type)) === keyOf(value));
      }
      case 'relation':
        return this.related(model, node.relation, row, node.where).length > 0;
      case 'condition':
        return this.compare(node, columnValue(row, node.column, node.path), node.path ? 'unknown' : typeOf(model, node.column));
    }
  }

  /** Rows a relation reaches from one row, in key order. */
  related(model: ModelDefinition, relation: RelationDefinition, row: Row, where: FilterNode | null): Row[] {
    const target = relation.target();
    if (target.connection !== model.connection) throw new Error(`${relation.name} leaves the connection: not EXISTS-able.`);
    const local = row[relation.localKey];
    if (local === null || local === undefined) return [];
    const keys = relation.pivot
      ? this.table(relation.pivot.connection, relation.pivot.table)
          .rows.filter((link) => keyOf(link[relation.pivot?.parentKey ?? '']) === keyOf(local))
          .map((link) => keyOf(link[relation.pivot?.relatedKey ?? '']))
      : [keyOf(local)];
    return this.rowsOf(target).filter(
      (candidate) => keys.includes(keyOf(candidate[relation.foreignKey])) && this.matches(target, candidate, where),
    );
  }

  private compare(node: ConditionNode, stored: unknown, type: ColumnType): boolean {
    const { operator } = node;
    if (operator === 'isNull') return stored === null || stored === undefined;
    if (stored === null || stored === undefined) {
      // The operand is still parsed: the engine rejects `integer = 'abc'` whatever the row holds.
      if (!TEXTUAL.has(operator)) list(node.value).forEach((value) => operand(value, type));
      return false;
    }
    if (operator === 'isNotNull') return true;
    const values = list(node.value);
    const pattern = text(values[0]);
    const content = asText(stored);
    switch (operator) {
      case 'like':
        return like(pattern).test(content);
      case 'notLike':
        return !like(pattern).test(content);
      case 'ilike':
        return like(pattern, 'i').test(content);
      case 'notIlike':
        return !like(pattern, 'i').test(content);
      case 'ilikeUnaccent':
        return like(unaccent(pattern), 'i').test(unaccent(content));
      case 'regexp':
        return regexp(pattern).test(content);
      case 'notRegexp':
        return !regexp(pattern).test(content);
      case 'date':
        return content.slice(0, 10) === operand(pattern, 'date');
      case 'notDate':
        return content.slice(0, 10) !== operand(pattern, 'date');
      default:
        break;
    }
    const orders = values.map((value) => this.order(stored, operand(value, type), type));
    const [first = 0, second = 0] = orders;
    switch (operator) {
      case 'eq':
        return first === 0;
      case 'ne':
        return first !== 0;
      case 'lt':
        return first < 0;
      case 'lte':
        return first <= 0;
      case 'gt':
        return first > 0;
      case 'gte':
        return first >= 0;
      case 'in':
        return orders.includes(0);
      case 'notIn':
        return !orders.includes(0);
      case 'between':
        return first >= 0 && second <= 0;
      case 'notBetween':
        return first < 0 || second > 0;
    }
  }

  private order(left: unknown, right: unknown, type: ColumnType): number {
    if (type === 'integer' || type === 'decimal') return Number(left) - Number(right);
    const [a, b] = [asText(left), asText(right)];
    if (a === b) return 0;
    if (type === 'date' || type === 'datetime') return a < b ? -1 : 1;
    return this.collator.compare(a, b) || (a < b ? 1 : -1);
  }

  // ── Order and aggregates ────────────────────────────────────────────────────

  sort(model: ModelDefinition, rows: readonly Row[], terms: readonly OrderTerm[]): Row[] {
    const keyed = rows.map((row) => ({ row, keys: terms.map((term) => this.orderValue(model, row, term)) }));
    keyed.sort((a, b) => {
      for (const [index, term] of terms.entries()) {
        const [left, right] = [a.keys[index], b.keys[index]];
        const type = left?.type ?? 'unknown';
        const result = this.compareNullable(left?.value, right?.value, type);
        if (result !== 0) return term.direction === 'desc' ? -result : result;
      }
      return 0;
    });
    return keyed.map(({ row }) => row);
  }

  /** PostgreSQL's default: nulls after every value. */
  private compareNullable(left: unknown, right: unknown, type: ColumnType): number {
    const [a, b] = [left ?? null, right ?? null];
    if (a === null || b === null) return a === b ? 0 : a === null ? 1 : -1;
    return typeof a === 'number' ? a - Number(b) : this.order(a, b, type);
  }

  private orderValue(model: ModelDefinition, row: Row, term: OrderTerm): { value: unknown; type: ColumnType } {
    if (term.kind === 'metric') return { value: row[term.alias], type: isNumeric(text(row[term.alias])) ? 'decimal' : 'unknown' };
    if (term.kind === 'column') {
      return { value: columnValue(row, term.column, term.path), type: term.path ? 'unknown' : typeOf(model, term.column) };
    }
    let current: Row | undefined = row;
    let owner = model;
    for (const hop of term.hops) {
      current = current && this.related(owner, hop.relation, current, hop.where)[0];
      owner = hop.relation.target();
    }
    return { value: current?.[term.column] ?? null, type: typeOf(owner, term.column) };
  }

  aggregate(model: ModelDefinition, rows: readonly Row[], name: string, column: string): unknown {
    if (column === '*') return rows.length;
    const type = typeOf(model, column);
    const values = rows.map((row) => row[column]).filter((value) => value !== null && value !== undefined);
    if (name === 'count') return values.length;
    if (values.length === 0) return null;
    if (name === 'min' || name === 'max') {
      const ordered = [...values].sort((a, b) => this.order(a, b, type));
      return name === 'min' ? ordered[0] : ordered[ordered.length - 1];
    }
    const scale = type === 'decimal' ? 2 : 0;
    const total = values.reduce<bigint>((sum, value) => sum + scaled(value, scale), 0n);
    if (name === 'sum') return decimalText(total, scale);
    // numeric average: 16 significant digits after the first one, as PostgreSQL prints it.
    const digits = 16;
    const average = (total * 10n ** BigInt(digits)) / 10n ** BigInt(scale);
    const count = BigInt(values.length);
    const rounded = (average * 2n + count) / (count * 2n);
    const whole = String(rounded / 10n ** BigInt(digits)).length;
    const kept = whole > 4 ? 12 : whole > 0 && rounded >= 10n ** BigInt(digits) ? 16 : 20;
    return kept >= digits ? decimalText(rounded, digits) : decimalText(rounded / 10n ** BigInt(digits - kept), kept);
  }

  /** Value as the column stores it, or the engine's complaint. */
  store(model: ModelDefinition, column: string, value: unknown): unknown {
    if (value === null || value === undefined) return null;
    const type = typeOf(model, column);
    switch (type) {
      case 'boolean':
        return typeof value === 'string' ? value !== '' && value !== '0' : Boolean(value);
      case 'integer':
      case 'decimal':
        return type === 'decimal' ? money(value) : operand(value as Scalar, type);
      case 'date':
        return text(value).slice(0, 10);
      case 'datetime':
        return text(value).replace('T', ' ').slice(0, 19);
      case 'json':
        return structuredClone(value);
      default:
        return text(value);
    }
  }
}

const TEXTUAL = new Set(['like', 'notLike', 'ilike', 'notIlike', 'ilikeUnaccent', 'regexp', 'notRegexp', 'date', 'notDate']);

export function typeOf(model: ModelDefinition, column: string): ColumnType {
  const definition = model.columns.find((candidate) => candidate.name === column);
  if (!definition) throw new FakePostgresError('42703', `column "${column}" of ${model.table} does not exist`);
  return definition.type;
}

function columnValue(row: Row, column: string, path?: readonly string[]): unknown {
  let value = row[column];
  for (const key of path ?? []) {
    value = typeof value === 'object' && value !== null ? (value as Record<string, unknown>)[key] : undefined;
  }
  return value === undefined ? null : value;
}

function asText(value: unknown): string {
  if (typeof value === 'boolean') return String(value);
  return text(value);
}

function list(value: ConditionNode['value']): Scalar[] {
  return Array.isArray(value) ? [...(value as readonly Scalar[])] : [value as Scalar];
}

function existsInCalendar(content: string): boolean {
  const [, day] = /^(\d{4}-\d\d-\d\d)/.exec(content) ?? [];
  return day === undefined || new Date(`${day}T00:00:00Z`).toISOString().startsWith(day);
}

/** Parses a bound value as the column's type. */
function operand(value: Scalar, type: ColumnType): unknown {
  if (type === 'integer') {
    const content = text(value);
    if (!/^-?\d+$/.test(content)) {
      throw new FakePostgresError('22P02', `invalid input syntax for type integer: "${content}"`);
    }
    if (Math.abs(Number(content)) > 2_147_483_647) {
      throw new FakePostgresError('22003', `value "${content}" is out of range for type integer`);
    }
    return Number(content);
  }
  if (type === 'decimal') {
    if (!isNumeric(text(value))) {
      throw new FakePostgresError('22P02', `invalid input syntax for type numeric: "${text(value)}"`);
    }
    return Number(value);
  }
  if (type === 'date' || type === 'datetime') {
    const content = value instanceof Date ? value.toISOString() : text(value);
    if (Number.isNaN(Date.parse(content)) || !existsInCalendar(content)) {
      throw new FakePostgresError('22007', `invalid input syntax for type ${type}: "${content}"`);
    }
    const normal = content.replace('T', ' ');
    return type === 'date' ? normal.slice(0, 10) : normal.length === 10 ? `${normal} 00:00:00` : normal.slice(0, 19);
  }
  if (type === 'boolean' && typeof value !== 'boolean') {
    throw new FakePostgresError('22P02', `invalid input syntax for type boolean: "${text(value)}"`);
  }
  return value;
}

/** numeric(12,2), rounding half away from zero on the decimal text. */
function money(value: unknown): string {
  const content = text(value);
  if (!isNumeric(content)) throw new FakePostgresError('22P02', `invalid input syntax for type numeric: "${content}"`);
  const [whole = '0', fraction = ''] = content.replace(/^-/, '').split('.');
  const digits = `${fraction}000`;
  const cents = BigInt(`${whole || '0'}${digits.slice(0, 2)}`) + (Number(digits[2]) >= 5 ? 1n : 0n);
  if (cents >= 10n ** 12n) throw new FakePostgresError('22003', 'numeric field overflow');
  return decimalText(content.startsWith('-') ? -cents : cents, 2);
}

function scaled(value: unknown, scale: number): bigint {
  const [whole = '0', fraction = ''] = text(value).split('.');
  return BigInt(whole + fraction.padEnd(scale, '0').slice(0, scale));
}

function decimalText(value: bigint, scale: number): string {
  if (scale === 0) return value.toString();
  const digits = (value < 0n ? -value : value).toString().padStart(scale + 1, '0');
  return `${value < 0n ? '-' : ''}${digits.slice(0, -scale)}.${digits.slice(-scale)}`;
}

function like(pattern: string, flags = ''): RegExp {
  let source = '';
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern.charAt(index);
    if (char === '%') source += '.*';
    else if (char === '_') source += '.';
    else source += (char === '\\' ? pattern.charAt((index += 1)) : char).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${source}$`, `s${flags}`);
}

function regexp(pattern: string): RegExp {
  try {
    return new RegExp(pattern);
  } catch {
    throw new FakePostgresError('2201B', `invalid regular expression: ${pattern}`);
  }
}

const unaccent = (value: string): string => value.normalize('NFD').replace(/\p{M}/gu, '');
