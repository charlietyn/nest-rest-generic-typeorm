import { join, keysIn } from './ast.js';
import type { FilterNode } from './ast.js';
import { badRequest } from './errors.js';
import type { ModelDefinition } from './metadata.js';
import { keyValue } from './operators.js';
import { isRecord, keyOf } from './values.js';
import type { Row } from './values.js';

/**
 * Complete key of one record, by column, from any accepted form: the value
 * itself for a single key; `value1,value2` in key order, or an object with every
 * key column (also as JSON text, for values that contain commas) for a composite
 * one. An incomplete composite key is a 400: it could address several rows.
 */
export function parseKey(model: ModelDefinition, id: unknown): Row {
  const { keyColumns, primaryKey } = model;
  if (keyColumns.length === 1) {
    return { [primaryKey]: keyValue(model, primaryKey, isRecord(id) ? id[primaryKey] : id) };
  }
  const parts = isRecord(id) ? id : fromText(keyColumns, keyOf(id));
  if (keyColumns.some((name) => parts[name] === undefined || parts[name] === null || parts[name] === '')) {
    throw badRequest(
      `${model.name} has a composite key: address a record by all of its columns (${keyColumns.join(',')}).`,
    );
  }
  return Object.fromEntries(keyColumns.map((name) => [name, keyValue(model, name, parts[name])]));
}

function fromText(columns: readonly string[], id: string): Row {
  if (id.startsWith('{')) {
    try {
      const decoded: unknown = JSON.parse(id);
      if (isRecord(decoded)) return decoded;
    } catch {
      // Not JSON: read it as plain values.
    }
  }
  const values = id.split(',');
  return values.length === columns.length ? Object.fromEntries(columns.map((name, i) => [name, values[i]])) : {};
}

export function keyOfRow(model: ModelDefinition, row: Row): Row {
  return Object.fromEntries(model.keyColumns.map((name) => [name, row[name]]));
}

/** Text that identifies a record: what an URL carries. Values with commas use the JSON form. */
export function keyText(model: ModelDefinition, row: Row): string {
  const values = model.keyColumns.map((name) => keyOf(row[name]));
  const plain = values.length === 1 || values.every((value) => !value.includes(',') && !value.startsWith('{'));
  return plain ? values.join(',') : JSON.stringify(Object.fromEntries(model.keyColumns.map((name, i) => [name, values[i]])));
}

/** The keys without repetitions, in their first order. */
export function uniqueRecordKeys(model: ModelDefinition, keys: readonly Row[]): Row[] {
  return [...new Map(keys.map((key) => [keyText(model, key), key])).values()];
}

/** Filter for the records with these keys. */
export function recordsWith(model: ModelDefinition, keys: readonly Row[]): FilterNode | null {
  if (model.keyColumns.length === 1 || keys.length === 0) {
    return keysIn(
      model.primaryKey,
      keys.map((key) => key[model.primaryKey]),
    );
  }
  return join(
    'or',
    keys.map((key) =>
      join(
        'and',
        model.keyColumns.map((name) => keysIn(name, [key[name]])),
      ),
    ),
  );
}
