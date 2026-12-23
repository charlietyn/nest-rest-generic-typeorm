import { isHidden } from './column-guard.js';
import { LoadedRecord } from './loaded-record.js';
import { findColumn } from './metadata.js';
import type { ColumnType, ModelDefinition } from './metadata.js';
import type { Row } from './values.js';

/**
 * How the serialiser looks at an ORM entity. Implementations must only report
 * what is already in memory: `undefined` means "not loaded" and the key is
 * omitted. Nothing here may trigger a query.
 */
export interface LoadedReader {
  value(entity: object, name: string): unknown;
}

/**
 * Reads own data properties only. Accessors are skipped: lazy relations are
 * implemented as getters or promises, and touching them would query.
 */
export const ownPropertyReader: LoadedReader = {
  value(entity, name) {
    const property = Object.getOwnPropertyDescriptor(entity, name);
    const value: unknown = property && 'value' in property ? property.value : undefined;
    return value instanceof Promise ? undefined : value;
  },
};

/** JSON form of records loaded by the core. */
export function serializeRecord(record: LoadedRecord): Row {
  return serialize(record, new Set());
}

/**
 * JSON form of an ORM entity: columns and relations present in memory, without
 * hidden columns. A repeated ancestor is reduced to its own columns.
 */
export function serializeEntity(
  model: ModelDefinition,
  entity: object,
  reader: LoadedReader = ownPropertyReader,
  ancestors: ReadonlySet<object> = new Set(),
): Row {
  const out: Row = {};
  for (const column of model.columns) {
    const value = reader.value(entity, column.name);
    if (value !== undefined && !isHidden(model, column.name)) out[column.name] = columnValue(model, column.name, value);
  }
  if (ancestors.has(entity)) return out;
  const path = new Set([...ancestors, entity]);
  for (const relation of Object.values(model.relations)) {
    const loaded = reader.value(entity, relation.name);
    if (loaded === undefined || isHidden(model, relation.name)) continue;
    const target = relation.target();
    if (Array.isArray(loaded)) {
      out[relation.outputKey] = loaded
        .filter((item): item is object => typeof item === 'object' && item !== null)
        .map((item) => serializeEntity(target, item, reader, path));
    } else if (loaded === null) {
      out[relation.outputKey] = null;
    } else if (typeof loaded === 'object') {
      out[relation.outputKey] = serializeEntity(target, loaded, reader, path);
    }
  }
  return out;
}

function serialize(record: LoadedRecord, ancestors: ReadonlySet<LoadedRecord>): Row {
  const { model, visible } = record;
  const out: Row = {};
  for (const [key, value] of Object.entries(record.values)) {
    if (value === undefined || isHidden(model, key) || (visible && !visible.has(key))) continue;
    out[key] = columnValue(model, key, value);
  }
  if (record.pivot) {
    out[record.pivot.key] = Object.fromEntries(
      Object.entries(record.pivot.values).map(([key, value]) => [key, jsonValue(value, 'unknown')]),
    );
  }
  if (ancestors.has(record)) return out;
  const path = new Set([...ancestors, record]);
  for (const [name, loaded] of record.relations) {
    if (isHidden(model, name)) continue;
    const key = model.relations[name]?.outputKey ?? name;
    out[key] =
      loaded === null
        ? null
        : loaded instanceof LoadedRecord
          ? serialize(loaded, path)
          : loaded.map((item) => serialize(item, path));
  }
  return out;
}

function columnValue(model: ModelDefinition, name: string, value: unknown): unknown {
  const column = findColumn(model, name);
  if (column?.serialize) return column.serialize(value);
  return jsonValue(value, column?.type ?? 'unknown');
}

const TIMESTAMP = /^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}:\d{2}:\d{2})(?:\.(\d{1,9}))?)?(?:Z|\+00(?::?00)?)?$/;

/** Laravel's JSON for a stored value: dates as UTC ISO 8601 with six fractional digits. */
export function jsonValue(value: unknown, type: ColumnType): unknown {
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString().replace(/\.(\d{3})Z$/, '.$1000Z');
  }
  if (typeof value === 'bigint') {
    return Number.isSafeInteger(Number(value)) ? Number(value) : value.toString();
  }
  if (Buffer.isBuffer(value)) return value.toString('base64');
  if (typeof value === 'string' && (type === 'datetime' || type === 'date')) {
    const match = TIMESTAMP.exec(value);
    if (match) return `${match[1]}T${match[2] ?? '00:00:00'}.${(match[3] ?? '').padEnd(6, '0').slice(0, 6)}Z`;
  }
  if (type === 'boolean' && (value === 0 || value === 1)) return value === 1;
  return value;
}
