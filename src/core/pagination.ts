import { join } from './ast.js';
import type { ColumnOrder, FilterNode, OrderTerm } from './ast.js';
import type { CoreConfig } from './config.js';
import { badRequest } from './errors.js';
import { decodeRecord } from './json-parameter.js';
import { qualifiedTable } from './metadata.js';
import type { ModelDefinition } from './metadata.js';
import type { Dialect } from './ports.js';
import { isEmpty, isRecord } from './values.js';
import type { Row, Scalar } from './values.js';

export type PageRequest =
  | { readonly mode: 'page'; readonly page: number; readonly size: number }
  | { readonly mode: 'cursor'; readonly cursor: unknown; readonly size: number };

/** `infinity` selects a cursor only when it is exactly `true`, as in RGC. */
export function parsePagination(
  pagination: unknown,
  perPage: number,
  config: CoreConfig['filtering'],
): PageRequest | null {
  if (pagination === null || pagination === undefined || pagination === '') return null;
  const options = decodeRecord(pagination, 'pagination', config.rejectInvalidJson);
  const sizeKey =
    'pageSize' in options ? 'pageSize' : Object.keys(options).find((key) => key.toLowerCase() === 'pagesize');
  const requested = sizeKey === undefined ? undefined : options[sizeKey];
  const size = pageSize(requested, perPage, config.maxPageSize);
  if (options['infinity'] === true) return { mode: 'cursor', cursor: options['cursor'], size };
  // Laravel reads an unusable page number as the first page.
  const page = Number(options['page'] ?? 1);
  return { mode: 'page', page: Number.isSafeInteger(page) && page > 1 ? page : 1, size };
}

/** Relation endpoints paginate only when the parameter carries something. */
export function parseOptionalPagination(
  pagination: unknown,
  perPage: number,
  config: CoreConfig['filtering'],
): PageRequest | null {
  const options = decodeRecord(pagination, 'pagination', config.rejectInvalidJson);
  return isEmpty(options) ? null : parsePagination(options, perPage, config);
}

/** Zero and negative sizes fall back to the model's, as in Laravel; text is a 400 (there, a 500). */
function pageSize(value: unknown, perPage: number, max: number | null): number {
  const fallback = Math.min(perPage, max ?? perPage);
  if (value === null || value === undefined) return fallback;
  const parsed = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  if (typeof parsed !== 'number' || !Number.isSafeInteger(parsed)) {
    throw badRequest('pagination.pageSize: must be a positive integer.');
  }
  if (max !== null && parsed > max) throw badRequest(`pagination.pageSize: must not exceed ${max}.`);
  return parsed > 0 ? parsed : fallback;
}

/** An answer without pages holds every row or none: a cut list would look complete. */
export function assertRowLimit(rows: number, max: number | null): void {
  if (max !== null && rows > max) throw badRequest(`Maximum rows (${max}) exceeded. Use pagination or filters.`);
}

/** Laravel LengthAwarePaginator. */
export interface PageEnvelope<T = Row> {
  current_page: number;
  data: T[];
  first_page_url: string;
  from: number | null;
  last_page: number;
  last_page_url: string;
  links: PageLink[];
  next_page_url: string | null;
  path: string;
  per_page: number;
  prev_page_url: string | null;
  to: number | null;
  total: number;
}

export interface PageLink {
  url: string | null;
  label: string;
  page?: number | null;
  active: boolean;
}

export function pageEnvelope<T>(
  data: T[],
  total: number,
  { page, size }: { page: number; size: number },
  path: string,
): PageEnvelope<T> {
  const lastPage = Math.max(1, Math.ceil(total / size));
  const url = (number: number): string => `${path}?page=${number}`;
  const from = data.length ? (page - 1) * size + 1 : null;
  return {
    current_page: page,
    data,
    first_page_url: url(1),
    from,
    last_page: lastPage,
    last_page_url: url(lastPage),
    links: pageLinks(page, lastPage, url),
    next_page_url: page < lastPage ? url(page + 1) : null,
    path,
    per_page: size,
    prev_page_url: page > 1 ? url(page - 1) : null,
    to: from === null ? null : from + data.length - 1,
    total,
  };
}

const ON_EACH_SIDE = 3;

function pageLinks(page: number, lastPage: number, url: (page: number) => string): PageLink[] {
  const numbers = pageWindow(page, lastPage).map(
    (item): PageLink =>
      item === null
        ? { url: null, label: '...', active: false }
        : { url: url(item), label: String(item), page: item, active: item === page },
  );
  const previous = page > 1 ? page - 1 : null;
  const next = page < lastPage ? page + 1 : null;
  return [
    { url: previous === null ? null : url(previous), label: '&laquo; Previous', page: previous, active: false },
    ...numbers,
    { url: next === null ? null : url(next), label: 'Next &raquo;', page: next, active: false },
  ];
}

/** Page numbers shown as links; `null` is an ellipsis (Laravel UrlWindow). */
function pageWindow(page: number, lastPage: number): (number | null)[] {
  const range = (start: number, end: number): number[] =>
    Array.from({ length: end - start + 1 }, (_item, index) => start + index);
  if (lastPage < ON_EACH_SIDE * 2 + 8) return range(1, lastPage);
  const edge = ON_EACH_SIDE + 4;
  const finish = range(lastPage - 1, lastPage);
  if (page <= edge) return [...range(1, edge + ON_EACH_SIDE), null, ...finish];
  if (page > lastPage - edge) return [1, 2, null, ...range(lastPage - (edge + ON_EACH_SIDE - 1), lastPage)];
  return [1, 2, null, ...range(page - ON_EACH_SIDE, page + ON_EACH_SIDE), null, ...finish];
}

/** Laravel CursorPaginator. */
export interface CursorEnvelope<T = Row> {
  data: T[];
  path: string;
  per_page: number;
  next_cursor: string | null;
  next_page_url: string | null;
  prev_cursor: string | null;
  prev_page_url: string | null;
}

interface Cursor {
  readonly values: Row;
  readonly forward: boolean;
}

/** Everything needed to read one cursor page; `limit` asks for one extra row to detect more. */
export interface CursorPlan {
  readonly order: ColumnOrder[];
  readonly where: FilterNode | null;
  readonly limit: number;
  readonly forward: boolean;
}

/** Same encoding as Laravel's Cursor: base64url of `{"table.column": value, "_pointsToNextItems": bool}`. */
export function encodeCursor(model: ModelDefinition, order: readonly ColumnOrder[], row: Row, forward: boolean): string {
  const values = order.map(({ column }) => [`${qualifiedTable(model)}.${column}`, cursorValue(row[column])] as const);
  return Buffer.from(JSON.stringify({ ...Object.fromEntries(values), _pointsToNextItems: forward })).toString('base64url');
}

/** A malformed cursor starts from the beginning, as in Laravel. */
function decodeCursor(value: unknown): Cursor | null {
  if (typeof value !== 'string' || value === '') return null;
  try {
    const decoded: unknown = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
    if (!isRecord(decoded) || !('_pointsToNextItems' in decoded)) return null;
    const { _pointsToNextItems: forward, ...values } = decoded;
    return { values, forward: forward !== false };
  } catch {
    return null;
  }
}

function cursorValue(value: unknown): unknown {
  if (value === undefined) return null;
  return typeof value === 'bigint' ? value.toString() : value;
}

export function planCursor(
  model: ModelDefinition,
  terms: readonly OrderTerm[],
  request: { cursor: unknown; size: number },
  dialect: Dialect,
): CursorPlan {
  const order = terms.map((term) => {
    if (term.kind !== 'column' || term.path) {
      throw badRequest('orderby: cursor pagination can only order by columns of the resource.');
    }
    return term;
  });
  const cursor = decodeCursor(request.cursor);
  const forward = cursor?.forward ?? true;
  const effective = forward ? order : order.map(reverse);
  return {
    order: effective,
    where: cursor ? after(model, effective, cursor.values, nullsAreHigh(dialect)) : null,
    limit: request.size + 1,
    forward,
  };
}

/** Rows of the page in request order, and the cursors to each side. */
export function readCursorPage(
  model: ModelDefinition,
  plan: CursorPlan,
  rows: Row[],
  request: { cursor: unknown; size: number },
): { rows: Row[]; next: string | null; previous: string | null; hasMore: boolean } {
  const hasMore = rows.length > request.size;
  const page = rows.slice(0, request.size);
  if (!plan.forward) page.reverse();
  const first = page[0];
  const last = page.at(-1);
  const started = decodeCursor(request.cursor) !== null;
  return {
    rows: page,
    next: last && (hasMore || (started && !plan.forward)) ? encodeCursor(model, plan.order, last, true) : null,
    previous: first && started && (plan.forward || hasMore) ? encodeCursor(model, plan.order, first, false) : null,
    hasMore,
  };
}

export function cursorEnvelope<T>(
  data: T[],
  size: number,
  cursors: { next: string | null; previous: string | null },
  path: string,
): CursorEnvelope<T> {
  const url = (cursor: string | null): string | null => (cursor ? `${path}?cursor=${cursor}` : null);
  return {
    data,
    path,
    per_page: size,
    next_cursor: cursors.next,
    next_page_url: url(cursors.next),
    prev_cursor: cursors.previous,
    prev_page_url: url(cursors.previous),
  };
}

function scalar(value: unknown): Scalar {
  if (value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return value;
  throw badRequest('The cursor does not match the requested orderby.');
}

const reverse = (term: ColumnOrder): ColumnOrder => ({ ...term, direction: term.direction === 'asc' ? 'desc' : 'asc' });

/** PostgreSQL sorts nulls after every value; the other engines before. */
const nullsAreHigh = (dialect: Dialect): boolean => dialect === 'postgres';

/** Rows that come strictly after the cursor: `a > x OR (a = x AND (b > y OR ...))`. */
function after(
  model: ModelDefinition,
  order: readonly ColumnOrder[],
  values: Row,
  nullsHigh: boolean,
): FilterNode | null {
  const [term, ...rest] = order;
  if (!term) return null;
  const key = `${qualifiedTable(model)}.${term.column}`;
  if (!(key in values)) throw badRequest('The cursor does not match the requested orderby.');
  const value = scalar(values[key]);
  const { column } = term;
  const isNullNode: FilterNode = { kind: 'condition', column, operator: 'isNull' };
  const nullsLast = nullsHigh === (term.direction === 'asc');
  const beyond: (FilterNode | null)[] =
    value === null
      ? [nullsLast ? null : { kind: 'condition', column, operator: 'isNotNull' }]
      : [
          { kind: 'condition', column, operator: term.direction === 'asc' ? 'gt' : 'lt', value },
          nullsLast ? isNullNode : null,
        ];
  if (rest.length) {
    const same: FilterNode = value === null ? isNullNode : { kind: 'condition', column, operator: 'eq', value };
    beyond.push(join('and', [same, after(model, rest, values, nullsHigh)]));
  }
  return join('or', beyond) ?? { kind: 'constant', value: false };
}
