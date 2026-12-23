import type { ColumnMetadata } from 'typeorm/metadata/ColumnMetadata';
import type { Driver } from 'typeorm';
import type { ColumnType } from '../core/index';

/** A column as the adapter needs it: its contract name, its SQL name and how its values travel. */
export interface TableColumn {
  readonly name: string;
  readonly databaseName: string;
  readonly type: ColumnType;
  /** Stores an instant with its zone: read and written as UTC. */
  readonly zoned: boolean;
  /** Exact decimal, not a floating point number. */
  readonly exact: boolean;
  /** Absent in a pivot table no entity describes. */
  readonly metadata?: ColumnMetadata;
}

const TYPES: Readonly<Record<string, ColumnType>> = Object.fromEntries(
  (
    [
      ['integer', 'int int2 int4 int8 integer smallint mediumint bigint tinyint serial bigserial smallserial year'],
      ['decimal', 'numeric decimal dec fixed money smallmoney float float4 float8 real double', 'double precision'],
      ['boolean', 'bool boolean bit'],
      ['date', 'date'],
      ['datetime', 'datetime datetime2 smalldatetime datetimeoffset timestamp timestamptz', 'timestamp without time zone', 'timestamp with time zone'],
      ['json', 'json jsonb'],
      ['uuid', 'uuid uniqueidentifier'],
      ['binary', 'blob tinyblob mediumblob longblob bytea binary varbinary image'],
      [
        'string',
        'char varchar nchar nvarchar text ntext tinytext mediumtext longtext citext character enum simple-enum time timetz',
        'character varying',
        'time without time zone',
        'time with time zone',
      ],
    ] as const
  ).flatMap(([type, words, ...phrases]) => [...words.split(' '), ...phrases].map((name) => [name, type])),
);

const ZONED = new Set(['timestamptz', 'timestamp with time zone', 'datetimeoffset']);
const FLOATING = new Set(['float', 'float4', 'float8', 'real', 'double', 'double precision']);

/** Name clients use: the property, or the column when only a relation declares it. */
export function contractName(column: ColumnMetadata): string {
  const ownedByRelation = column.relationMetadata?.propertyName === column.propertyName;
  return ownedByRelation || column.embeddedMetadata ? column.databaseName : column.propertyName;
}

export function describeColumn(column: ColumnMetadata, driver: Driver): TableColumn {
  // The driver stores `simple-json` as text: only the declared type tells.
  const simple = column.type === 'simple-json' || column.type === 'simple-array';
  const declared = simple || column.isArray ? 'json' : driver.normalizeType(column).toLowerCase();
  const base = { name: contractName(column), databaseName: column.databaseName, metadata: column };
  return {
    ...base,
    type: isFlag(column, declared) ? 'boolean' : (TYPES[declared] ?? 'unknown'),
    zoned: ZONED.has(declared),
    exact: TYPES[declared] === 'decimal' && !FLOATING.has(declared),
  };
}

/** MySQL has no boolean type: `Boolean` and `tinyint(1)` are its booleans. */
function isFlag(column: ColumnMetadata, declared: string): boolean {
  return column.type === Boolean || (declared === 'tinyint' && (column.type === 'boolean' || column.type === 'bool' || column.width === 1));
}
