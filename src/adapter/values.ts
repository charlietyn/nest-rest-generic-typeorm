import type { Driver } from 'typeorm';
import { isRecord, text } from '../core/values';
import { columnValue } from '../core/index';
import type { Dialect } from '../core/index';
import type { TableColumn } from './columns';

const DATE_TIME = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?)(?:Z|[+-]\d{2}:?\d{2})?$/;

const utc = (value: Date): string => value.toISOString().replace('T', ' ').replace('Z', '');

/** Current time as Laravel stores it: UTC, whole seconds. */
export function now(): string {
  return utc(new Date()).slice(0, 19);
}

/** A bound value in a form every driver sends unchanged. */
export function parameter(value: unknown, dialect: Dialect): unknown {
  if (typeof value === 'bigint') return value.toString();
  if (value instanceof Date) return utc(value);
  if (typeof value === 'boolean' && dialect === 'sqlite') return value ? 1 : 0;
  return value;
}

/** An operand compared with a column. */
export function operand(value: unknown, column: TableColumn, dialect: Dialect): unknown {
  // PostgreSQL refuses a value of another type; the others would convert it.
  const checked = dialect === 'postgres' ? value : columnValue(value, column, dialect);
  return column.type === 'datetime' ? dateTime(checked, column, dialect) : parameter(checked, dialect);
}

/** Wall-clock text without `T` or offset, as Laravel stores it. What is not a date goes to the engine, which refuses it. */
function dateTime(value: unknown, column: TableColumn, dialect: Dialect): unknown {
  if (value instanceof Date) return column.zoned && dialect !== 'mysql' ? `${utc(value)}+00:00` : utc(value);
  const content = text(value);
  if (column.zoned) return /[T ]\d{2}:\d{2}/.test(content) && !/(Z|[+-]\d{2}:?\d{2})$/.test(content) ? `${content}+00:00` : content;
  const [, date, time] = DATE_TIME.exec(content) ?? [];
  return date && time ? `${date} ${time}` : content;
}

/** How a value is stored: by TypeORM's own conversion, or bound as it is where that conversion would alter it. */
export type StoredValue = { readonly native: unknown } | { readonly bound: unknown };

export function stored(value: unknown, column: TableColumn, dialect: Dialect): StoredValue {
  if (value === null || value === undefined) return { native: null };
  if (dialect === 'sqlite' && (column.type === 'date' || column.type === 'datetime')) columnValue(value, column, dialect);
  if (column.metadata?.transformer) return { native: value };
  switch (column.type) {
    case 'boolean':
      // Eloquent's cast. TypeORM would store `"1"` as false.
      return { native: typeof value === 'string' ? value !== '' && value !== '0' : Boolean(value) };
    case 'integer':
    case 'decimal': {
      const number = typeof value === 'boolean' ? Number(value) : parameter(value, dialect);
      if (dialect === 'postgres') return { native: number };
      const valid = columnValue(number, column, dialect);
      // The SQL Server driver would send a floating point number, already rounded.
      return dialect === 'mssql' ? { bound: text(valid) } : { native: valid };
    }
    case 'datetime':
      // TypeORM would read the text in the server's time zone.
      return { bound: dateTime(value, column, dialect) };
    case 'date': {
      if (value instanceof Date) return { native: utc(value).slice(0, 10) };
      const [, date] = DATE_TIME.exec(text(value)) ?? [];
      return dialect === 'mssql' ? { bound: date ?? text(value) } : { native: date ?? text(value) };
    }
    case 'json':
    case 'binary':
      return { native: value };
    case 'string':
    case 'uuid':
      return { native: text(value) };
    default:
      return { native: isRecord(value) || Array.isArray(value) ? JSON.stringify(value) : parameter(value, dialect) };
  }
}

/** A selected value in the form the core expects. */
export function hydrated(value: unknown, column: TableColumn, driver: Driver): unknown {
  if (value === null || value === undefined) return null;
  const { metadata, type } = column;
  if (metadata && (metadata.transformer || type === 'json')) return driver.prepareHydratedValue(value, metadata) as unknown;
  switch (type) {
    case 'boolean':
      return Buffer.isBuffer(value) ? value[0] === 1 : value === true || value === 1 || value === '1';
    case 'integer':
      // Drivers give 64-bit integers as text.
      return typeof value === 'string' && Number.isSafeInteger(Number(value)) ? Number(value) : value;
    case 'datetime':
      return typeof value === 'string' ? value.replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '') : value;
    default:
      return value;
  }
}
