import type { ColumnType } from './metadata.js';
import type { Dialect, DriverError } from './ports.js';
import { text } from './values.js';

/** The code each engine gives a value of the wrong type. */
const INVALID: Readonly<Record<Dialect, string>> = {
  postgres: '22P02',
  mysql: '1366',
  mariadb: '1366',
  mssql: '245',
  sqlite: 'SQLITE_MISMATCH',
  mongodb: '121',
};

/** A value its column cannot hold. Answered as the engine's own error for it: 422. */
export class InvalidColumnValueError extends Error {
  readonly driver: DriverError;

  constructor(column: string, dialect: Dialect) {
    super(`Invalid value for column '${column}'`);
    this.name = 'InvalidColumnValueError';
    this.driver = { dialect, code: INVALID[dialect], message: this.message, column };
  }
}

const NUMBERS = { integer: /^\s*[+-]?\d+\s*$/, decimal: /^\s*[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?\s*$/i } as const;
const FLAGS: ReadonlyMap<string, boolean> = new Map([
  ...['true', 't', 'yes', 'y', 'on', '1'].map((word) => [word, true] as const),
  ...['false', 'f', 'no', 'n', 'off', '0'].map((word) => [word, false] as const),
]);

/**
 * The value as an integer, decimal or boolean column takes it; other types pass unchanged.
 * Adapters call it for keys, operands and stored values on engines that convert in silence:
 * MySQL reads `'1abc'` as 1, so a wrong key would reach, or delete, somebody else's row.
 */
export function columnValue(value: unknown, column: { name: string; type: ColumnType }, dialect: Dialect): unknown {
  if (value === null || value === undefined) return value;
  switch (column.type) {
    case 'integer':
    case 'decimal':
      if (typeof value === 'boolean') return Number(value);
      if (NUMBERS[column.type].test(text(value))) return value;
      throw new InvalidColumnValueError(column.name, dialect);
    case 'boolean': {
      const flag = FLAGS.get(text(value).trim().toLowerCase());
      if (flag === undefined) throw new InvalidColumnValueError(column.name, dialect);
      return flag;
    }
    default:
      return value;
  }
}
