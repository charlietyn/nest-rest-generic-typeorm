import { badRequest } from './errors.js';
import type { CoreHttpException } from './errors.js';
import { findColumn, qualifiedTable } from './metadata.js';
import type { ColumnDefinition, ModelDefinition } from './metadata.js';
import type { ColumnSelection } from './ports.js';

export interface ResolvedColumn {
  readonly definition: ColumnDefinition;
  readonly path?: readonly string[];
}

/** Whether the name belongs to the model itself: bare, `table.column` or `schema.table.column`. */
export function isOwnColumn(model: ModelDefinition, column: string): boolean {
  const base = column.split('->', 1)[0] ?? column;
  const dot = base.lastIndexOf('.');
  if (dot < 0) return true;
  const qualifier = base.slice(0, dot);
  return qualifier === model.table || qualifier === qualifiedTable(model);
}

export function unknownColumn(model: ModelDefinition, column: string): CoreHttpException {
  return badRequest(`Column '${column}' does not exist on ${qualifiedTable(model)}.`);
}

/** Hidden columns are compared ignoring case, like the databases do: `PASSWORD` must not slip through. */
export function isHidden(model: ModelDefinition, name: string): boolean {
  const lower = name.toLowerCase();
  return model.hidden.some((hidden) => hidden.toLowerCase() === lower);
}

/** What a client wants a column for. */
export type ColumnUse = 'filter' | 'sort' | 'aggregate';

/** Resolves a column a client names, or fails with a 400 when it is unknown or hidden. */
export function assertQueryable(model: ModelDefinition, column: string, use: ColumnUse): ResolvedColumn {
  const requested = column.trim();
  if (!isOwnColumn(model, requested)) throw unknownColumn(model, requested);
  const { name, path } = parse(requested);
  assertVisible(model, name, use);
  return resolve(model, name, path);
}

export function assertVisible(model: ModelDefinition, name: string, use: ColumnUse): void {
  if (isHidden(model, name)) throw badRequest(`Column '${name}' of ${model.name} cannot be used to ${use}.`);
}

/** Every column of the model. Hidden ones are read (relations may need them) and dropped on output. */
export function wholeRow(model: ModelDefinition): ColumnSelection[] {
  return model.columns.map(({ name }) => ({ column: name, as: name }));
}

/** Columns to read for a `select`; the whole row when it names none that can be shown. */
export function selectColumns(model: ModelDefinition, select: readonly string[]): ColumnSelection[] {
  const selected = namedColumns(model, select);
  return selected.length ? selected : wholeRow(model);
}

/** Columns a client lists for output. Hidden ones are dropped, as Laravel does; unknown ones fail with a 400. */
export function namedColumns(model: ModelDefinition, select: readonly string[]): ColumnSelection[] {
  const selected = new Map<string, ColumnSelection>();
  for (const entry of select) {
    const [expression = '', alias] = entry.trim().split(/\s+as\s+/i, 2);
    if (!isOwnColumn(model, expression)) throw unknownColumn(model, expression);
    const { name, path } = parse(expression);
    if (name === '*') {
      for (const column of wholeRow(model)) selected.set(column.as, column);
      continue;
    }
    if (isHidden(model, name)) continue;
    const resolved = resolve(model, name, path);
    const as = alias?.trim() ?? (path ? expression : resolved.definition.name);
    // An alias names an output key: it may not shadow a column, hidden ones least of all.
    if (alias !== undefined && (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(as) || findColumn(model, as))) {
      throw badRequest(`select: '${as}' is not a valid alias.`);
    }
    selected.set(as, { column: resolved.definition.name, ...(path ? { path } : {}), as });
  }
  return [...selected.values()];
}

function parse(column: string): { name: string; path?: string[] } {
  const [base = '', ...path] = column.split('->');
  const name = base.slice(base.lastIndexOf('.') + 1).trim();
  return path.length ? { name, path: path.map((segment) => segment.replace(/^'|'$/g, '')) } : { name };
}

function resolve(model: ModelDefinition, name: string, path?: string[]): ResolvedColumn {
  const definition = findColumn(model, name);
  // JSON path segments reach dialect-specific SQL: only plain names are accepted.
  if (!definition || path?.some((segment) => !/^[A-Za-z0-9_-]+$/.test(segment))) {
    throw unknownColumn(model, [name, ...(path ?? [])].join('->'));
  }
  return path ? { definition, path } : { definition };
}
