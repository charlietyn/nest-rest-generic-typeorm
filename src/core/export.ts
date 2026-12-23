import { assertVisible, isHidden } from './column-guard.js';
import { CoreConfigurationError } from './errors.js';
import type { ModelDefinition } from './metadata.js';
import { isList, isNumeric, text } from './values.js';
import type { Row } from './values.js';

export interface ExportTable {
  readonly title: string;
  readonly columns: readonly string[];
  readonly rows: readonly Row[];
}

/** Produces the files. Replace it to use templates or other libraries. */
export interface ExportRenderer {
  xlsx(table: ExportTable): Promise<Buffer>;
  pdf(table: ExportTable): Promise<Buffer>;
}

/** Columns to export: `columns`, else `select`, else the fillable ones. Hidden columns fail or are left out. */
export function exportColumns(model: ModelDefinition, columns: unknown, select: readonly string[] = ['*']): string[] {
  const requested = normalizeColumns(columns);
  if (requested.length) {
    for (const column of requested) assertVisible(model, column, 'export');
    return requested;
  }
  const selected = select.length === 1 && select[0] === '*' ? [] : normalizeColumns(select);
  return selected.length ? selected : model.fillable.filter((column) => !isHidden(model, column));
}

function normalizeColumns(columns: unknown): string[] {
  const list: unknown[] = typeof columns === 'string' ? columns.split(',') : isList(columns) ? columns : [];
  return list
    .filter((column): column is string => typeof column === 'string')
    .map((column) => column.trim())
    .filter((column) => column !== '');
}

/** A name safe for a header, with the right extension. */
export function exportFilename(requested: unknown, fallback: string): string {
  if (typeof requested !== 'string') return fallback;
  const extension = fallback.slice(fallback.lastIndexOf('.'));
  const name = requested
    .replace(/[^\p{L}\p{M}\p{N}._ -]/gu, '_')
    .replace(/^[. ]+/, '')
    .slice(0, 120);
  if (name === '') return fallback;
  return name.toLowerCase().endsWith(extension) ? name : `${name}${extension}`;
}

/** Objects become JSON text: exceljs would read `{formula}` as a formula to run. */
function cell(value: unknown): string | number | boolean | null {
  if (value === null || value === undefined) return null;
  return typeof value === 'number' || typeof value === 'boolean' ? value : text(value);
}

/** Text that is a number becomes one, as in the Laravel export; codes with leading zeros stay text. */
function sheetCell(value: unknown): string | number | boolean | null {
  const content = cell(value);
  const numeric = typeof content === 'string' && /^-?(0|[1-9]\d{0,14})(\.\d+)?$/.test(content);
  return numeric && content.replace(/\D/g, '').length <= 15 ? Number(content) : content;
}

/** Quoted CSV. Text a spreadsheet would run as a formula is escaped with an apostrophe. */
export function csvOf(table: ExportTable): Buffer {
  const quote = (value: unknown): string => {
    const content = cell(value);
    if (content === null) return '""';
    const formula = typeof content === 'string' && /^[=+\-@\t\r]/.test(content) && !isNumeric(content);
    return `"${(formula ? `'${content}` : text(content)).replace(/"/g, '""')}"`;
  };
  const rows = table.rows.map((row) => table.columns.map((column) => row[column]));
  return Buffer.from([table.columns, ...rows].map((row) => `${row.map(quote).join(',')}\n`).join(''), 'utf8');
}

/** `Content-Disposition` with an ASCII name and, when it differs, the exact one. */
export function contentDisposition(filename: string): string {
  const ascii = filename.normalize('NFKD').replace(/[^\x20-\x7e]/g, '');
  const plain = /^[A-Za-z0-9._-]+$/.test(ascii) ? ascii : `"${ascii.replace(/["\\]/g, '_')}"`;
  const exact = ascii === filename ? '' : `; filename*=utf-8''${encodeURIComponent(filename)}`;
  return `attachment; filename=${plain}${exact}`;
}

interface Sheet {
  addRow(values: unknown[]): unknown;
}
interface ExcelModule {
  Workbook: new () => { addWorksheet(name: string): Sheet; xlsx: { writeBuffer(): Promise<ArrayBuffer | Uint8Array> } };
}
interface PdfDocument {
  on(event: string, listener: (chunk: Uint8Array) => void): unknown;
  fontSize(size: number): PdfDocument;
  text(value: string): PdfDocument;
  moveDown(lines?: number): PdfDocument;
  end(): void;
}
type PdfModule = new (options: { margin: number; size: string }) => PdfDocument;

/** Default renderer over the optional peers `exceljs` and `pdfkit`, loaded on first use. */
export class DefaultExportRenderer implements ExportRenderer {
  async xlsx(table: ExportTable): Promise<Buffer> {
    const { Workbook } = await optional<ExcelModule>('exceljs');
    const workbook = new Workbook();
    const sheet = workbook.addWorksheet(sheetName(table.title));
    sheet.addRow([...table.columns]);
    for (const row of table.rows) sheet.addRow(table.columns.map((column) => sheetCell(row[column])));
    const content = await workbook.xlsx.writeBuffer();
    return content instanceof Uint8Array ? Buffer.from(content) : Buffer.from(new Uint8Array(content));
  }

  async pdf(table: ExportTable): Promise<Buffer> {
    const Pdf = await optional<PdfModule>('pdfkit');
    const document = new Pdf({ margin: 30, size: 'A4' });
    const chunks: Uint8Array[] = [];
    const done = new Promise<Buffer>((resolve) => {
      document.on('data', (chunk) => void chunks.push(chunk));
      document.on('end', () => resolve(Buffer.concat(chunks)));
    });
    document.fontSize(16).text(table.title).moveDown();
    document.fontSize(9).text(table.columns.join(' | ')).moveDown(0.5);
    for (const row of table.rows) document.text(table.columns.map((column) => text(cell(row[column]))).join(' | '));
    document.end();
    return done;
  }
}

/** Excel limits sheet names to 31 characters and forbids some of them. */
function sheetName(title: string): string {
  return title.replace(/[\\/*?:[\]]/g, ' ').slice(0, 31) || 'Worksheet';
}

/** The name is a variable so that type checking does not require the optional package. */
async function optional<T>(name: string): Promise<T> {
  try {
    const loaded = (await import(name)) as T & { default?: T };
    return loaded.default ?? loaded;
  } catch (error) {
    throw new CoreConfigurationError(`Exports need the optional package '${name}': ${text((error as Error).message)}`);
  }
}
