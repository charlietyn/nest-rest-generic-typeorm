import type { Dialect, DriverError } from './ports.js';
import { InvalidColumnValueError } from './column-values.js';
import { isRecord } from './values.js';

export type DatabaseErrorType =
  | 'unique'
  | 'foreign_key'
  | 'not_null'
  | 'check'
  | 'too_long'
  | 'invalid_type'
  | 'out_of_range'
  | 'conflict'
  | 'connection'
  | 'statement'
  | 'unknown';

/** What a client may learn about a database failure: its kind and the field, never a value. */
export interface DatabaseErrorInfo {
  readonly type: DatabaseErrorType;
  readonly status: number;
  readonly code: string;
  readonly message: string;
  readonly severity: 'warning' | 'error' | 'critical';
  readonly field?: string;
  readonly hint?: string;
}

const KINDS: Readonly<Record<DatabaseErrorType, readonly [number, DatabaseErrorInfo['severity'], string]>> = {
  unique: [409, 'warning', 'Duplicate entry: This record already exists in the database'],
  foreign_key: [422, 'warning', 'Foreign key constraint violation'],
  not_null: [422, 'warning', 'Required field missing: A mandatory value was not provided'],
  check: [422, 'warning', 'Check constraint violation: Value does not meet requirements'],
  too_long: [422, 'warning', 'String data too long: Value exceeds maximum length'],
  invalid_type: [422, 'warning', 'Invalid text representation: Data type mismatch'],
  out_of_range: [422, 'warning', 'Numeric value out of range'],
  conflict: [409, 'warning', 'Transaction conflict: try again'],
  connection: [503, 'critical', 'Database connection failure'],
  statement: [500, 'error', 'Database error occurred'],
  unknown: [500, 'error', 'Database error occurred'],
};

type Codes = Readonly<Record<string, DatabaseErrorType>>;

const POSTGRES: Codes = {
  '23505': 'unique',
  '23503': 'foreign_key',
  '23001': 'foreign_key',
  '23502': 'not_null',
  '23514': 'check',
  '22001': 'too_long',
  '22P02': 'invalid_type',
  '22021': 'invalid_type',
  '22007': 'invalid_type',
  '22008': 'invalid_type',
  '2201B': 'invalid_type',
  '22003': 'out_of_range',
  '40001': 'conflict',
  '40P01': 'conflict',
  '55P03': 'conflict',
};
const MYSQL: Codes = {
  '1062': 'unique',
  '1451': 'foreign_key',
  '1452': 'foreign_key',
  '1048': 'not_null',
  '1364': 'not_null',
  '3819': 'check',
  '1406': 'too_long',
  '1366': 'invalid_type',
  '1292': 'invalid_type',
  '1525': 'invalid_type',
  '1139': 'invalid_type',
  '3685': 'invalid_type',
  '3691': 'invalid_type',
  '3692': 'invalid_type',
  '3696': 'invalid_type',
  '1264': 'out_of_range',
  '1213': 'conflict',
  '1205': 'conflict',
  '1045': 'connection',
  '2002': 'connection',
  '2006': 'connection',
  '2013': 'connection',
};
const MSSQL: Codes = {
  '2627': 'unique',
  '2601': 'unique',
  '547': 'foreign_key',
  '515': 'not_null',
  '8152': 'too_long',
  '2628': 'too_long',
  '245': 'invalid_type',
  '241': 'invalid_type',
  '242': 'invalid_type',
  '295': 'invalid_type',
  '8023': 'invalid_type',
  '8114': 'invalid_type',
  '8115': 'out_of_range',
  '248': 'out_of_range',
  '1205': 'conflict',
  '1222': 'conflict',
  '233': 'connection',
  '4060': 'connection',
  '18456': 'connection',
};
const SQLITE: Codes = {
  SQLITE_CONSTRAINT_UNIQUE: 'unique',
  SQLITE_CONSTRAINT_PRIMARYKEY: 'unique',
  SQLITE_CONSTRAINT_FOREIGNKEY: 'foreign_key',
  SQLITE_CONSTRAINT_NOTNULL: 'not_null',
  SQLITE_CONSTRAINT_CHECK: 'check',
  SQLITE_MISMATCH: 'invalid_type',
  SQLITE_BUSY: 'conflict',
  SQLITE_LOCKED: 'conflict',
  SQLITE_CANTOPEN: 'connection',
};
const MONGODB: Codes = { '11000': 'unique', '11001': 'unique', '121': 'check', '112': 'conflict', '18': 'connection' };

const TABLES: Readonly<Record<Dialect, Codes>> = {
  postgres: POSTGRES,
  mysql: MYSQL,
  mariadb: MYSQL,
  mssql: MSSQL,
  sqlite: SQLITE,
  mongodb: MONGODB,
};

const CONNECTION_CODES = ['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'ENOTFOUND', 'EHOSTUNREACH', 'ESOCKET', 'ELOGIN'];

export function classifyDatabaseError(error: DriverError): DatabaseErrorInfo {
  const type = kindOf(error);
  const [status, severity, message] = KINDS[type];
  const field = fieldOf(error, type);
  const base = { type, status, severity, code: error.code };
  return field === undefined ? { ...base, message } : { ...base, ...describeField(type, field, message), field };
}

/** Laravel's texts, without the table, the constraint and the value it also quotes. */
function describeField(type: DatabaseErrorType, field: string, message: string): { message: string; hint?: string } {
  switch (type) {
    case 'unique':
      return {
        message: `Duplicate entry for '${field}': The value already exists`,
        hint: `Use a different value for '${field}' or update the existing record`,
      };
    case 'not_null':
      return {
        message: `Required field '${field}' is missing: This field cannot be null`,
        hint: `Provide a value for required field '${field}'`,
      };
    default:
      return { message };
  }
}

function kindOf({ code, dialect, message }: DriverError): DatabaseErrorType {
  if (CONNECTION_CODES.includes(code) || (dialect === 'postgres' && code.startsWith('08'))) return 'connection';
  // A SQL Server 547 is also raised by CHECK constraints.
  if (dialect === 'mssql' && code === '547' && /CHECK constraint/i.test(message)) return 'check';
  return (dialect && TABLES[dialect][code]) ?? 'statement';
}

/** Column named by the driver. Only identifiers are extracted, never the offending value. */
const FIELD_PATTERNS: readonly RegExp[] = [
  /Key \(([^)=]+)\)=/, // PostgreSQL detail
  /null value in column "([^"]+)"/,
  /Column '([^']+)' cannot be null/,
  /Field '([^']+)' doesn't have a default value/,
  /for column '([^']+)' at row/,
  /for column '([^']+)'/,
  /NULL into column '([^']+)'/,
  /constraint failed: (?:\w+\.)?(\w+(?:, (?:\w+\.)?\w+)*)$/, // SQLite
  /dup key: \{ ?([\w.]+):/, // MongoDB
];

function fieldOf(error: DriverError, type: DatabaseErrorType): string | undefined {
  if (error.column !== undefined && error.column !== '') return error.column;
  if (type === 'statement' || type === 'connection' || type === 'conflict') return undefined;
  for (const source of [error.detail ?? '', error.message]) {
    for (const pattern of FIELD_PATTERNS) {
      const field = pattern.exec(source)?.[1];
      if (field !== undefined) return field.replace(/\b\w+\.(?=\w)/g, '').replace(/"/g, '');
    }
  }
  return undefined;
}

/** Finds the driver error inside whatever wrappers the ORM adds (`driverError`, `original`, `cause`...). */
export function detectDriverError(error: unknown): DriverError | null {
  const seen = new Set<unknown>();
  const pending: unknown[] = [error];
  for (let depth = 0; depth < 12 && pending.length; depth += 1) {
    const current = pending.shift();
    if (!isRecord(current) || seen.has(current)) continue;
    seen.add(current);
    const found = current instanceof InvalidColumnValueError ? current.driver : fromDriver(current);
    if (found) return found;
    pending.push(current['driverError'], current['original'], current['parent'], current['cause'], current['previous']);
  }
  return null;
}

function fromDriver(error: Record<string, unknown>): DriverError | null {
  const { code, errno, number, name } = error;
  const base = {
    message: string(error['message']) ?? '',
    ...optional('detail', string(error['detail'])),
    ...optional('column', string(error['column'])),
  };
  if (typeof code === 'string' && CONNECTION_CODES.includes(code)) return { ...base, code };
  if (typeof code === 'string' && code.startsWith('SQLITE_')) {
    return { ...base, dialect: 'sqlite', code: sqliteCode(code, base.message) };
  }
  if (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code) && ('severity' in error || 'routine' in error)) {
    return { ...base, dialect: 'postgres', code };
  }
  if (typeof errno === 'number' && ('sqlState' in error || 'sqlMessage' in error)) {
    return { ...base, dialect: 'mysql', code: String(errno) };
  }
  if (typeof number === 'number' && (name === 'RequestError' || 'procName' in error || 'lineNumber' in error)) {
    return { ...base, dialect: 'mssql', code: String(number) };
  }
  if (typeof code === 'number' && typeof name === 'string' && name.startsWith('Mongo')) {
    return { ...base, dialect: 'mongodb', code: String(code) };
  }
  return null;
}

/** The `sqlite3` package reports the generic code; the message tells the constraint. */
function sqliteCode(code: string, message: string): string {
  if (code !== 'SQLITE_CONSTRAINT') return code;
  if (message.includes('UNIQUE')) return 'SQLITE_CONSTRAINT_UNIQUE';
  if (message.includes('FOREIGN KEY')) return 'SQLITE_CONSTRAINT_FOREIGNKEY';
  if (message.includes('NOT NULL')) return 'SQLITE_CONSTRAINT_NOTNULL';
  return message.includes('CHECK') ? 'SQLITE_CONSTRAINT_CHECK' : code;
}

function string(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function optional<K extends string>(key: K, value: string | undefined): Partial<Record<K, string>> {
  return value === undefined ? {} : ({ [key]: value } as Partial<Record<K, string>>);
}
