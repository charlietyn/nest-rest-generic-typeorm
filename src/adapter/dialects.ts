import { badRequest } from '../core/index';
import type { Dialect } from '../core/index';

export type Binder = (value: unknown) => string;
export interface TextMatch {
  readonly negate: boolean;
  readonly ignore: 'nothing' | 'case' | 'case and accents';
}

/** The SQL that differs between engines. Every argument is an escaped identifier or an expression built from them. */
export interface SqlDialect {
  readonly name: Dialect;
  text(expression: string): string;
  datePart(expression: string): string;
  /** Text with every stored digit, in UTC. Drivers would cut it to milliseconds and move it to the local zone. */
  dateTimeText(expression: string, zoned: boolean): string;
  dateText(expression: string): string;
  decimalText(expression: string): string;
  /** Text of a value inside a JSON column; SQL NULL when it is absent or JSON null. */
  jsonText(expression: string, path: readonly string[], bind: Binder): string;
  matches(expression: string, pattern: string, match: TextMatch, bind: Binder): string;
  regexp(expression: string, pattern: string, negate: boolean, bind: Binder): string;
  /** Operand of SUM or AVG, so that integers neither overflow nor lose their decimals. */
  operand(expression: string, aggregate: 'sum' | 'avg', integer: boolean): string;
}

const not = (negate: boolean): string => (negate ? 'NOT ' : '');
const as = (expression: string, type: string): string => `CAST(${expression} AS ${type})`;
const same = (expression: string): string => expression;
const quoted = (path: readonly string[]): string =>
  `$${path.map((key) => (/^\d+$/.test(key) ? `[${key}]` : `."${key.replace(/["\\]/g, '\\$&')}"`)).join('')}`;

const postgres: SqlDialect = {
  name: 'postgres',
  text: (expression) => as(expression, 'text'),
  datePart: (expression) => as(expression, 'date'),
  dateTimeText: (expression, zoned) => as(zoned ? `(${expression} AT TIME ZONE 'UTC')` : expression, 'text'),
  dateText: (expression) => as(expression, 'text'),
  decimalText: same,
  jsonText: (expression, path, bind) =>
    `jsonb_extract_path_text(${as(expression, 'jsonb')}, ${path.map((key) => as(bind(key), 'text')).join(', ')})`,
  matches(expression, pattern, { negate, ignore }, bind) {
    const operator = `${not(negate)}${ignore === 'nothing' ? 'LIKE' : 'ILIKE'}`;
    return ignore === 'case and accents'
      ? `unaccent(${expression}) ${operator} unaccent(${as(bind(pattern), 'text')})`
      : `${expression} ${operator} ${bind(pattern)}`;
  },
  regexp: (expression, pattern, negate, bind) => `${expression} ${negate ? '!~' : '~'} ${bind(pattern)}`,
  operand: same,
};

const mysql: SqlDialect = {
  name: 'mysql',
  text: (expression) => as(expression, 'CHAR'),
  datePart: (expression) => `DATE(${expression})`,
  dateTimeText: (expression) => as(expression, 'CHAR'),
  dateText: (expression) => as(expression, 'CHAR'),
  decimalText: same,
  jsonText(expression, path, bind) {
    const value = `JSON_EXTRACT(${expression}, ${bind(quoted(path))})`;
    return `CASE WHEN JSON_TYPE(${value}) = 'NULL' THEN NULL ELSE JSON_UNQUOTE(${value}) END`;
  },
  matches(expression, pattern, { negate, ignore }, bind) {
    const operator = `${not(negate)}LIKE`;
    if (ignore === 'nothing') return `${expression} ${operator} ${bind(pattern)}`;
    const value = `CONVERT(${expression} USING utf8mb4)`;
    // The default collation also ignores accents: name one that does not.
    return ignore === 'case'
      ? `LOWER(${value}) COLLATE utf8mb4_bin ${operator} LOWER(${bind(pattern)})`
      : `${value} COLLATE utf8mb4_unicode_ci ${operator} ${bind(pattern)}`;
  },
  regexp: (expression, pattern, negate, bind) => `${expression} ${not(negate)}REGEXP ${bind(pattern)}`,
  operand: same,
};

/** Neither engine escapes with a backslash unless told to; SQL Server also reads `[...]` as a class. */
const ESCAPED = String.raw`ESCAPE '\'`;

const mssql: SqlDialect = {
  name: 'mssql',
  text: (expression) => as(expression, 'nvarchar(max)'),
  datePart: (expression) => as(expression, 'date'),
  dateTimeText: (expression, zoned) =>
    `CONVERT(varchar(33), ${zoned ? `SWITCHOFFSET(${expression}, '+00:00')` : expression}, 121)`,
  dateText: (expression) => `CONVERT(varchar(10), ${expression}, 23)`,
  decimalText: (expression) => as(expression, 'varchar(64)'),
  jsonText(expression, path, bind) {
    const key = bind(quoted(path));
    return `COALESCE(JSON_VALUE(${expression}, ${key}), JSON_QUERY(${expression}, ${key}))`;
  },
  matches(expression, pattern, { negate, ignore }, bind) {
    const collation = { nothing: '', case: ' COLLATE Latin1_General_CI_AS', 'case and accents': ' COLLATE Latin1_General_CI_AI' };
    return `${expression}${collation[ignore]} ${not(negate)}LIKE ${bind(pattern.replace(/\[/g, '\\['))} ${ESCAPED}`;
  },
  regexp: () => unsupported('regexp', 'SQL Server'),
  operand: (expression, aggregate, integer) =>
    aggregate === 'avg' ? as(expression, 'decimal(38, 10)') : integer ? as(expression, 'bigint') : expression,
};

const sqlite: SqlDialect = {
  name: 'sqlite',
  text: (expression) => as(expression, 'text'),
  datePart: (expression) => `date(${expression})`,
  dateTimeText: same,
  dateText: same,
  decimalText: same,
  jsonText: (expression, path, bind) => as(`json_extract(${expression}, ${bind(quoted(path))})`, 'text'),
  matches(expression, pattern, { negate, ignore }, bind) {
    if (ignore === 'case and accents') return unsupported('ilikeu', 'SQLite');
    // LIKE already ignores the case of ASCII letters; SQLite knows no other.
    return `${expression} ${not(negate)}LIKE ${bind(pattern)} ${ESCAPED}`;
  },
  regexp: () => unsupported('regexp', 'SQLite'),
  operand: same,
};

function unsupported(operator: string, engine: string): never {
  throw badRequest(`The ${operator} operator is not supported by ${engine}.`);
}

export function sqlDialect(name: Dialect): SqlDialect {
  switch (name) {
    case 'postgres':
      return postgres;
    case 'mysql':
      return mysql;
    case 'mariadb':
      return { ...mysql, name };
    case 'mssql':
      return mssql;
    case 'sqlite':
      return sqlite;
    case 'mongodb':
      throw new Error('MongoDB is not a SQL dialect.');
  }
}
