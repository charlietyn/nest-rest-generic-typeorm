import { rejectAggregates } from './aggregate-spec.js';
import { equals, join, notTrashed } from './ast.js';
import type { FilterNode } from './ast.js';
import { authorizeFields } from './authorization.js';
import type { FieldWriteMode } from './authorization.js';
import type { CacheOptions } from './cache.js';
import { isHidden } from './column-guard.js';
import { InvalidColumnValueError } from './column-values.js';
import { badRequest, modelNotFound } from './errors.js';
import { exportColumns } from './export.js';
import type { ExportTable } from './export.js';
import { HierarchyReader } from './hierarchy-reader.js';
import { hierarchyFieldOf, paginateRoots, parseListHierarchy, parseShowHierarchy } from './hierarchy.js';
import { LoadedRecord } from './loaded-record.js';
import { findColumn } from './metadata.js';
import type { ModelDefinition, ModelRef } from './metadata.js';
import { keyValue } from './operators.js';
import { parsePagination } from './pagination.js';
import type { TransactionHandle } from './ports.js';
import { entityKeys, findEntityKey } from './read-params.js';
import type { ReadParams } from './read-params.js';
import { keyOfRow, keyText, parseKey, recordsWith, uniqueRecordKeys } from './record-key.js';
import { SYSTEM_CONTEXT } from './request-context.js';
import type { RequestContext } from './request-context.js';
import { envelope, plainRead, ResourceReader } from './resource-reader.js';
import type { PreparedRead } from './resource-reader.js';
import type { CoreRuntime } from './runtime.js';
import { serializeRecord } from './serializer.js';
import { isEmpty, isList, isRecord, text } from './values.js';
import type { Row } from './values.js';

export interface WriteResult {
  success: boolean;
  model?: Row;
  message?: string;
}

export interface BulkResult {
  success: boolean;
  models: WriteResult[];
}

export interface ResourceOptions {
  cache?: CacheOptions;
  /** Enforces `fieldsByRole` on this resource, whatever the runtime's default. */
  fieldWriteMode?: FieldWriteMode;
}

/** CRUD, bulk, soft delete, tree and export operations of one model. Usable outside HTTP. */
export class ResourceService {
  readonly reader: ResourceReader;
  private readonly trees: HierarchyReader;

  constructor(
    readonly runtime: CoreRuntime,
    private readonly ref: ModelRef,
    private readonly options: ResourceOptions = {},
  ) {
    this.reader = new ResourceReader(runtime);
    this.trees = new HierarchyReader(runtime, this.reader);
  }

  get model(): ModelDefinition {
    return this.runtime.adapter.metadata.describe(this.ref);
  }

  /** `{data}`, a page, a cursor page, a tree or global metrics, depending on the parameters. */
  async list(params: ReadParams = {}, request: RequestContext = SYSTEM_CONTEXT): Promise<Row> {
    const { runtime, model } = this;
    const prepared = await this.reader.prepare(model, params, request);
    const cacheOptions = this.options.cache ?? {};
    const read = (): Promise<Row> => this.listUncached(prepared, params, request);
    return runtime.cache.uses('list_all', cacheOptions, { ...params })
      ? runtime.cache.remember('list_all', prepared.models, { ...params }, request, cacheOptions, read)
      : read();
  }

  private async listUncached(prepared: PreparedRead, params: ReadParams, request: RequestContext): Promise<Row> {
    if (prepared.aggregate) return { data: await this.reader.aggregate(prepared) };
    const { model } = prepared;
    const { filtering } = this.runtime.config;
    if (!isEmpty(params.hierarchy)) {
      hierarchyFieldOf(model, 'listing');
      const options = parseListHierarchy(params.hierarchy);
      if (options) {
        const { pagination } = params;
        const paged = pagination !== null && pagination !== undefined;
        const tree = await this.trees.list(prepared, options, paged);
        return paged ? paginateRoots(tree, pagination, model.perPage, filtering) : { data: tree };
      }
    }
    const page = parsePagination(params.pagination, model.perPage, filtering);
    return envelope(await this.reader.read(prepared, page, request), request, 'resource');
  }

  /** `{data: record | null}` with the first match. */
  async getOne(params: ReadParams = {}, request: RequestContext = SYSTEM_CONTEXT): Promise<Row> {
    rejectAggregates({ ...params }, 'get_one');
    const { runtime } = this;
    const prepared = await this.reader.prepare(this.model, params, request);
    const cacheOptions = this.options.cache ?? {};
    const read = async (): Promise<Row> => {
      const record = await this.reader.first(prepared);
      return { data: record && serializeRecord(record) };
    };
    return runtime.cache.uses('get_one', cacheOptions, { ...params })
      ? runtime.cache.remember('get_one', prepared.models, { ...params }, request, cacheOptions, read)
      : read();
  }

  /** The record itself, without envelope. Filters do not apply; `select`, `relations` and `hierarchy` do. */
  async show(id: unknown, params: ReadParams = {}, request: RequestContext = SYSTEM_CONTEXT): Promise<Row> {
    rejectAggregates({ ...params }, 'show');
    const { model } = this;
    const key = parseKey(model, id);
    const prepared = await this.reader.prepare(model, params, request, { single: true });
    if (!isEmpty(params.hierarchy)) {
      hierarchyFieldOf(model, 'show');
      const options = parseShowHierarchy(params.hierarchy);
      if (options) return this.trees.show(prepared, options, key[model.primaryKey]);
    }
    const record = await this.reader.first({ ...prepared, where: recordsWith(model, [key]) });
    if (!record) throw modelNotFound(model, [keyText(model, key)]);
    return serializeRecord(record);
  }

  /** Whether a create body carries a list: a JSON list, or one under the entity key. */
  isBulk(payload: unknown): boolean {
    return this.bulkItems(payload) !== undefined;
  }

  /** One record: `{success, model}`. A list: `{success, "0": {...}, "1": {...}}`, all or nothing. */
  async create(payload: unknown, request: RequestContext = SYSTEM_CONTEXT): Promise<Row> {
    const listed = this.bulkItems(payload);
    if (listed === undefined) {
      const values = this.fillable(payload, request);
      const { result } = await this.write((tx) => this.insert(values, tx));
      return { ...result };
    }
    if (isEmpty(listed) || typeof listed !== 'object' || listed === null) {
      throw badRequest('Bad Request:Params must be an array or object value');
    }
    const items = Object.values(listed).map((item) => this.fillable(item, request));
    const created = await this.write(async (tx) => {
      const results: WriteResult[] = [];
      for (const values of items) results.push((await this.insert(values, tx)).result);
      return results;
    });
    return { success: true, ...created };
  }

  async update(id: unknown, payload: unknown, request: RequestContext = SYSTEM_CONTEXT): Promise<WriteResult> {
    const values = this.fillable(payload, request);
    return this.write((tx) => this.updateOne(id, values, tx));
  }

  /** Records that each carry their key, in one transaction. */
  async updateMany(items: unknown, request: RequestContext = SYSTEM_CONTEXT): Promise<BulkResult> {
    const changes = this.keyedItems(items).map(({ id, item }) => ({ id, values: this.fillable(item, request) }));
    return this.write(async (tx) => {
      const models: WriteResult[] = [];
      for (const { id, values } of changes) models.push(await this.updateOne(id, values, tx));
      return { success: true, models };
    });
  }

  /** The list of a bulk-update body. */
  bulkUpdateItems(body: unknown): unknown[] {
    const keys = entityKeys(this.model.modelKey);
    const key = findEntityKey(body, keys);
    const items = key !== null && isRecord(body) ? body[key] : undefined;
    if (!isList(items)) {
      throw badRequest(`bulk-update: the body must carry '${keys.join("' or '")}' with a list of records.`);
    }
    return items;
  }

  /** Records with their key, or a 400 that names the one that lacks it. */
  keyedItems(items: unknown): { id: unknown; item: Row }[] {
    const { keyColumns } = this.model;
    if (!isList(items)) throw badRequest('The request must carry a list of records.');
    return items.map((item, index) => {
      const missing = isRecord(item) ? keyColumns.find((name) => (item[name] ?? null) === null) : keyColumns[0];
      if (!isRecord(item) || missing !== undefined) throw badRequest(`bulk-update: record ${index} has no '${missing}'.`);
      return { id: keyColumns.length === 1 ? item[keyColumns[0] ?? ''] : keyOfRow(this.model, item), item };
    });
  }

  async destroy(id: unknown): Promise<WriteResult> {
    return this.write(async (tx) => {
      const record = await this.findForWrite(id, 'active', tx);
      await this.remove([record], tx);
      return { success: true, model: serializeRecord(await this.afterRemoval(record, tx)) };
    });
  }

  /** Deletes the ids that exist. `success` tells whether any did. */
  async destroyMany(ids: readonly unknown[]): Promise<{ success: boolean }> {
    if (ids.length === 0) return { success: false };
    return this.write(async (tx) => {
      const { model } = this;
      const keys = uniqueRecordKeys(
        model,
        ids.map((id) => parseKey(model, id)),
      );
      const records: LoadedRecord[] = [];
      const { batchSize } = this.runtime.config.relations;
      for (let index = 0; index < keys.length; index += batchSize) {
        const where = join('and', [recordsWith(model, keys.slice(index, index + batchSize)), notTrashed(model)]);
        records.push(...(await this.reader.fetch(plainRead(model), { where }, tx)));
      }
      if (records.length) await this.remove(records, tx);
      return { success: records.length > 0 };
    });
  }

  async restore(id: unknown): Promise<WriteResult> {
    return this.write((tx) => this.restoreOne(id, tx));
  }

  async restoreMany(ids: readonly unknown[]): Promise<BulkResult> {
    return this.each(ids, (id, tx) => this.restoreOne(id, tx));
  }

  async forceDelete(id: unknown): Promise<WriteResult> {
    return this.write((tx) => this.forceDeleteOne(id, tx));
  }

  async forceDeleteMany(ids: readonly unknown[]): Promise<BulkResult> {
    return this.each(ids, (id, tx) => this.forceDeleteOne(id, tx));
  }

  async exportTable(
    params: ReadParams,
    request: RequestContext = SYSTEM_CONTEXT,
    context: 'exportExcel' | 'exportPdf' = 'exportExcel',
  ): Promise<ExportTable> {
    rejectAggregates({ ...params }, context);
    const { data } = await this.list(params, request);
    return {
      title: 'Worksheet',
      columns: exportColumns(this.model, params.columns, params.select),
      rows: isList(data) ? data.filter(isRecord) : [],
    };
  }

  // ── Building blocks shared with relation endpoints ──────────────────────────

  /** Values a client may write: known fillable columns the caller's roles allow. */
  fillable(payload: unknown, request: RequestContext): Row {
    if (!isRecord(payload)) throw badRequest('Bad Request:Params must be an array or object value');
    const { model } = this;
    const { denied, mode } = this.fieldRule(request);
    const allowed = authorizeFields(payload, denied, mode);
    const values = Object.entries(allowed).filter(([name, value]) => value !== undefined && model.fillable.includes(name));
    for (const [name, value] of values) this.assertSingle(name, value);
    return Object.fromEntries(values);
  }

  /**
   * A body without the fields the caller may not write, so that no rule judges them.
   * `listed` looks inside the lists or objects the body wraps its records in, too.
   */
  authorized(body: unknown, request: RequestContext, listed: boolean): unknown {
    const { denied, mode } = this.fieldRule(request);
    if (denied.length === 0) return body;
    const strip = (value: unknown, depth: number): unknown => {
      if (isList(value)) return value.map((item) => (isRecord(item) ? authorizeFields(item, denied, mode) : item));
      if (!isRecord(value)) return value;
      const entries = Object.entries(authorizeFields(value, denied, mode));
      if (depth === 0) return Object.fromEntries(entries);
      return Object.fromEntries(
        entries.map(([key, item]) => [key, findColumn(this.model, key) ? item : strip(item, depth - 1)]),
      );
    };
    // `{"products": {"0": {...}}}` is the deepest accepted form.
    return strip(body, listed ? 2 : 0);
  }

  private fieldRule(request: RequestContext): { denied: readonly string[]; mode: FieldWriteMode } {
    const { runtime, model } = this;
    const declared = Object.keys(model.fieldsByRole).length > 0;
    const mode = this.options.fieldWriteMode ?? runtime.fieldWriteMode ?? (declared ? 'silent' : 'off');
    const free = request.internal || mode === 'off';
    return { mode, denied: free ? [] : runtime.fieldAuthorizer.deniedFields(model, request.user) };
  }

  /** A list or an object belongs in a JSON column: anywhere else an ORM would store it as odd text. */
  private assertSingle(name: string, value: unknown): void {
    const { runtime, model } = this;
    const type = findColumn(model, name)?.type ?? 'unknown';
    if (type === 'json' || type === 'binary' || type === 'unknown' || !(isList(value) || isRecord(value))) return;
    throw new InvalidColumnValueError({ name, type }, runtime.adapter.connections.describe(model.connection).dialect);
  }

  /**
   * Inserts. `result` answers what was given plus the generated key, not the
   * database defaults; `row` is the stored row, for the caller's own use.
   */
  async insert(values: Row, tx: TransactionHandle): Promise<{ row: Row; result: WriteResult & { model: Row } }> {
    const { model } = this;
    const given = { ...model.defaults, ...values };
    const row = await this.runtime.adapter.writes.insert(model, given, tx);
    const visible = new Set([...Object.keys(given), ...model.timestamps, ...model.keyColumns]);
    const shown = new LoadedRecord(model, ordered(row, visible), visible);
    return { row, result: { success: true, model: serializeRecord(shown) } };
  }

  /** Runs a write in one transaction and drops the affected cache entries once it commits. */
  write<T>(work: (tx: TransactionHandle) => Promise<T>): Promise<T> {
    const { runtime, model } = this;
    return runtime.adapter.transactions.run(model.connection, async (tx) => {
      const result = await work(tx);
      this.invalidateAfterCommit(tx);
      return result;
    });
  }

  invalidateAfterCommit(tx: TransactionHandle): void {
    const { runtime, model } = this;
    const models = [model, ...model.cacheInvalidates.map((ref) => runtime.adapter.metadata.describe(ref))];
    tx.afterCommit(() => runtime.cache.invalidate(models));
  }

  /** Writes the values, if any, and returns the complete record. */
  async save(record: LoadedRecord, values: Row, tx: TransactionHandle): Promise<LoadedRecord> {
    const { model } = this;
    if (Object.keys(values).length === 0) return record;
    const row = await this.runtime.adapter.writes.update(model, keyOfRow(model, record.values), values, tx);
    return new LoadedRecord(model, row, null, record.pivot);
  }

  /** Soft or physical deletion, as the model declares. */
  async remove(records: readonly LoadedRecord[], tx: TransactionHandle): Promise<void> {
    const { model, runtime } = this;
    const keys = records.map((record) => keyOfRow(model, record.values));
    if (model.softDeleteColumn === undefined) await runtime.adapter.writes.delete(model, keys, tx);
    else await runtime.adapter.writes.softDelete(model, keys, tx);
  }

  private async updateOne(id: unknown, values: Row, tx: TransactionHandle): Promise<WriteResult> {
    const { model } = this;
    // Laravel updates through `firstOrFail`, whose message names no id.
    const record = await this.findForWrite(id, 'active', tx, { column: model.fieldKeyUpdate, named: false });
    return { success: true, model: serializeRecord(await this.save(record, values, tx)) };
  }

  private async restoreOne(id: unknown, tx: TransactionHandle): Promise<WriteResult> {
    const { model, runtime } = this;
    if (model.softDeleteColumn === undefined) {
      return { success: false, message: 'Model is not soft-deletable; nothing to restore.' };
    }
    const record = await this.findForWrite(id, 'any', tx);
    if (record.values[model.softDeleteColumn] === null) {
      return { success: true, model: serializeRecord(record), message: 'Record is not deleted.' };
    }
    const row = await runtime.adapter.writes.restore(model, keyOfRow(model, record.values), tx);
    return { success: true, model: serializeRecord(new LoadedRecord(model, row)) };
  }

  private async forceDeleteOne(id: unknown, tx: TransactionHandle): Promise<WriteResult> {
    const record = await this.findForWrite(id, 'any', tx);
    await this.runtime.adapter.writes.delete(this.model, [keyOfRow(this.model, record.values)], tx);
    return { success: true, model: serializeRecord(record) };
  }

  private each(
    ids: readonly unknown[],
    work: (id: unknown, tx: TransactionHandle) => Promise<WriteResult>,
  ): Promise<BulkResult> {
    return this.write(async (tx) => {
      const models: WriteResult[] = [];
      for (const id of ids) models.push(await work(id, tx));
      return { success: models.every((result) => result.success), models };
    });
  }

  /** The one record a write addresses, by its key or by the unique column the model updates by. */
  private async findForWrite(
    id: unknown,
    rows: 'active' | 'any',
    tx: TransactionHandle,
    { column, named = true }: { column?: string | undefined; named?: boolean } = {},
  ): Promise<LoadedRecord> {
    const { model } = this;
    const byId: FilterNode | null =
      column === undefined ? recordsWith(model, [parseKey(model, id)]) : equals(column, keyValue(model, column, id));
    const where = join('and', [byId, rows === 'active' ? notTrashed(model) : null]);
    const [record, another] = await this.reader.fetch(plainRead(model), { where, limit: 2 }, tx);
    if (!record) throw modelNotFound(model, named ? [isRecord(id) ? keyText(model, id) : id] : []);
    if (another) throw badRequest(`Several ${model.name} records have ${column ?? 'the id'} '${text(id)}'.`);
    return record;
  }

  /** Eloquent shows the new deletion date; read it back only when the model exposes it. */
  private async afterRemoval(record: LoadedRecord, tx: TransactionHandle): Promise<LoadedRecord> {
    const { model } = this;
    if (model.softDeleteColumn === undefined || isHidden(model, model.softDeleteColumn)) return record;
    const where = recordsWith(model, [keyOfRow(model, record.values)]);
    const [trashed] = await this.reader.fetch(plainRead(model), { where, limit: 1 }, tx);
    return trashed ?? record;
  }

  /** `undefined` when the body is one record. */
  private bulkItems(payload: unknown): unknown {
    if (isList(payload)) return payload;
    if (!isRecord(payload)) return undefined;
    const key = findEntityKey(payload, entityKeys(this.model.modelKey));
    // A column may share the entity's name: only a structure is a list of records.
    if (key !== null && payload[key] !== null && !(findColumn(this.model, key) && !isList(payload[key]))) {
      return payload[key];
    }
    return Object.prototype.hasOwnProperty.call(payload, '0') ? payload : undefined;
  }
}

function ordered(row: Row, names: Iterable<string>): Row {
  const out: Row = {};
  for (const name of names) if (name in row) out[name] = row[name];
  return out;
}
