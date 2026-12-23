import { badRequest } from './errors.js';
import { isEmpty, isList, isRecord } from './values.js';

/**
 * A structured request parameter arrives as an object (JSON body) or as a JSON
 * string (query). Blank is "not sent"; malformed JSON is a 400, never "no filter".
 */
export function decodeJson(value: unknown, param: string, rejectInvalid = true): unknown {
  if (typeof value !== 'string') return value;
  if (value.trim() === '') return null;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    if (!rejectInvalid) return value;
    throw badRequest(`The ${param} parameter is not valid JSON.`);
  }
}

/** Decoded parameter as a record; a JSON list becomes a record of its indexes. */
export function decodeRecord(value: unknown, param: string, rejectInvalid = true): Record<string, unknown> {
  const decoded = decodeJson(value, param, rejectInvalid);
  if (isRecord(decoded)) return decoded;
  return isList(decoded) ? { ...decoded } : {};
}

/** Decoded parameter as a list; an object becomes the list of its values. */
export function decodeList(value: unknown, param: string, rejectInvalid = true): unknown[] {
  const decoded = decodeJson(value, param, rejectInvalid);
  if (isList(decoded)) return decoded;
  return isRecord(decoded) ? Object.values(decoded) : [];
}

/** `select`: JSON list, JSON string or comma-separated text. Empty means every column. */
export function parseSelect(select: unknown): string[] {
  if (select === null || select === undefined || select === '' || (isList(select) && select.length === 0)) return ['*'];
  let columns: unknown[];
  if (typeof select === 'string') {
    columns = splitSelect(select);
  } else {
    columns = isList(select) ? select : isRecord(select) ? Object.values(select) : [select];
  }
  const names = columns
    .filter((column) => column !== null && column !== undefined && typeof column !== 'object')
    .map((column) => String(column).trim())
    .filter((column) => column !== '');
  return names.length ? names : ['*'];
}

function splitSelect(select: string): unknown[] {
  try {
    const decoded: unknown = JSON.parse(select);
    if (typeof decoded === 'string') return [decoded];
    if (isList(decoded)) return decoded;
    if (isRecord(decoded)) return Object.values(decoded);
  } catch {
    // Not JSON: comma-separated names.
  }
  return select.split(',');
}

/** Query strings carry no types; flags accept the usual spellings. */
export function toBoolean(value: unknown): boolean | undefined {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0;
  if (typeof value !== 'string') return undefined;
  const name = value.trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(name)) return true;
  if (['0', 'false', 'no', 'off', ''].includes(name)) return false;
  return undefined;
}

/** A flag as PHP reads it in a condition: anything but empty or `0` counts, even the text `false`. */
export function isTruthy(value: unknown): boolean {
  return !isEmpty(value);
}
