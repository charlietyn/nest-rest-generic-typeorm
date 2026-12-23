import type { ColumnType } from './metadata.js';
import type { Dialect, DriverError } from './ports.js';
import { text } from './values.js';

/** The codes each engine gives a value of the wrong type and a date it cannot read. */
const INVALID: Readonly<Record<Dialect, readonly [value: string, date: string]>> = {
  postgres: ['22P02', '22007'],
  mysql: ['1366', '1525'],
  mariadb: ['1366', '1525'],
  mssql: ['245', '241'],
  sqlite: ['SQLITE_MISMATCH', 'SQLITE_MISMATCH'],
  mongodb: ['121', '121'],
};

interface Column {
  readonly name: string;
  readonly type: ColumnType;
}

/** A value its column cannot hold. Answered as the engine's own error for it: 422. */
export class InvalidColumnValueError extends Error {
  readonly driver: DriverError;

  constructor({ name: column, type }: Column, dialect: Dialect) {
    super(`Invalid value for column '${column}'`);
    this.name = 'InvalidColumnValueError';
    this.driver = { dialect, code: INVALID[dialect][type === 'date' || type === 'datetime' ? 1 : 0], message: this.message, column };
  }
}

const NUMBERS = { integer: /^\s*[+-]?\d+\s*$/, decimal: /^\s*[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?\s*$/i } as const;
const FLAGS: ReadonlyMap<string, boolean> = new Map([
  ...['true', 't', 'yes', 'y', 'on', '1'].map((word) => [word, true] as const),
  ...['false', 'f', 'no', 'n', 'off', '0'].map((word) => [word, false] as const),
]);

/** An ISO date must exist in the calendar; other forms only have to be readable. */
function isDate(content: string): boolean {
  const [, year, month, day] = /^\s*(\d{4})-(\d{1,2})-(\d{1,2})(?!\d)/.exec(content) ?? [];
  if (year !== undefined) {
    const [y, m, d] = [Number(year), Number(month), Number(day)];
    if (m < 1 || m > 12 || d < 1 || d > new Date(Date.UTC(y, m, 0)).getUTCDate()) return false;
  }
  return !Number.isNaN(Date.parse(content));
}

/**
 * The value as an integer, decimal, boolean or date column takes it; other types pass unchanged.
 * Adapters call it for keys, operands and stored values on engines that convert in silence:
 * MySQL reads `'1abc'` as 1, so a wrong key would reach, or delete, somebody else's row.
 */
export function columnValue(value: unknown, column: Column, dialect: Dialect): unknown {
  if (value === null || value === undefined) return value;
  switch (column.type) {
    case 'integer':
    case 'decimal':
      if (typeof value === 'boolean') return Number(value);
      if (NUMBERS[column.type].test(text(value))) return value;
      throw new InvalidColumnValueError(column, dialect);
    case 'date':
    case 'datetime':
      if (value instanceof Date ? Number.isNaN(value.getTime()) : !isDate(text(value))) {
        throw new InvalidColumnValueError(column, dialect);
      }
      return value;
    case 'boolean': {
      const flag = FLAGS.get(text(value).trim().toLowerCase());
      if (flag === undefined) throw new InvalidColumnValueError(column, dialect);
      return flag;
    }
    default:
      return value;
  }
}
