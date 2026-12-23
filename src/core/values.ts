/** A plain record as exchanged with adapters: keys are contract (API) column names. */
export type Row = Record<string, unknown>;

/** Value a filter condition may carry once decoded. */
export type Scalar = string | number | bigint | boolean | null | Date;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && !(value instanceof Date);
}

export function isList(value: unknown): value is unknown[] {
  return Array.isArray(value);
}

/** PHP `empty()` for the shapes a request parameter can take. */
export function isEmpty(value: unknown): boolean {
  if (value === undefined || value === null || value === false || value === '' || value === 0 || value === '0') return true;
  if (Array.isArray(value)) return value.length === 0;
  return isRecord(value) && Object.keys(value).length === 0;
}

/** PHP `gettype()` names: they are part of the public error texts. */
export function phpType(value: unknown): string {
  if (value === null || value === undefined) return 'NULL';
  if (typeof value === 'boolean') return 'boolean';
  if (typeof value === 'number') return Number.isInteger(value) ? 'integer' : 'double';
  if (typeof value === 'bigint') return 'integer';
  if (typeof value === 'string') return 'string';
  return 'array';
}

/** Text of any value without the `[object Object]` trap. */
export function text(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'bigint' || typeof value === 'boolean') return String(value);
  if (value instanceof Date) return value.toISOString();
  return JSON.stringify(value) ?? '';
}

const NUMERIC = /^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/;

export function isNumeric(value: string): boolean {
  return NUMERIC.test(value);
}

/** PHP `$value + 0`, keeping integers beyond 2^53 exact as bigint. */
export function toNumber(value: string): number | bigint {
  if (/^[+-]?\d+$/.test(value)) {
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) ? parsed : BigInt(value.replace(/^\+/, ''));
  }
  return Number(value);
}

/** Laravel `Str::snake`. */
export function snake(value: string): string {
  if (/^[a-z]+$/.test(value)) return value;
  return value
    .replace(/(^|\s)([a-z])/g, (_match, space: string, letter: string) => space + letter.toUpperCase())
    .replace(/\s+/g, '')
    .replace(/(.)(?=[A-Z])/g, '$1_')
    .toLowerCase();
}

/** Identity key for ids that may arrive as `1` or `"1"` depending on the driver. */
export function keyOf(value: unknown): string {
  return text(value);
}

export function uniqueKeys(values: Iterable<unknown>): unknown[] {
  const seen = new Map<string, unknown>();
  for (const value of values) {
    if (value === null || value === undefined) continue;
    const key = keyOf(value);
    if (!seen.has(key)) seen.set(key, value);
  }
  return [...seen.values()];
}

export function chunk<T>(values: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let index = 0; index < values.length; index += size) out.push(values.slice(index, index + size));
  return out;
}
