import type { AttachMode } from './abilities.js';
import { rejectAggregates } from './aggregate-spec.js';
import { keysIn } from './ast.js';
import type { FilterNode } from './ast.js';
import { badRequest, CoreHttpException, notFound } from './errors.js';
import { exportColumns } from './export.js';
import type { ExportTable } from './export.js';
import type { LoadedRecord } from './loaded-record.js';
import { crossesConnection } from './metadata.js';
import type { ModelDefinition, PivotDefinition, RelationDefinition } from './metadata.js';
import { keyValue } from './operators.js';
import { parseOptionalPagination } from './pagination.js';
import type { PivotEntry, TransactionHandle } from './ports.js';
import { entityKeys } from './read-params.js';
import type { ReadParams } from './read-params.js';
import { keyText, parseKey, recordsWith, uniqueRecordKeys } from './record-key.js';
import { parseRelations } from './relation-paths.js';
import type { RequestContext } from './request-context.js';
import { envelope, plainRead, scopeOf } from './resource-reader.js';
import type { ReadScope } from './resource-reader.js';
import { ResourceService } from './resource-service.js';
import { runInTransactions } from './runtime.js';
import { serializeRecord } from './serializer.js';
import { isList, isRecord, keyOf, uniqueKeys } from './values.js';
import type { Row } from './values.js';

/** How a controller exposes one relation. */
export interface RelationEndpointOptions {
  /** Name of the relation in the model. Default: the key it is configured under. */
  relation?: string;
  /**
   * What the plain write routes of a many-to-many relation act on. `records` (default) creates and
   * deletes related records; `links` only attaches and detaches existing ones.
   */
  writes?: 'records' | 'links';
  /** Lets an update move the record to another parent. Off by default: it escapes the parent's checks. */
  reparent?: boolean;
  /** Body keys that may hold the data. Bulk endpoints also accept the relation's and the entity's name. */
  dataKey?: string | readonly string[];
  /** Whether deleting also deletes the related record, not only the link. Default: yes, as in RGC. */
  deleteRelated?: boolean;
  /** Pivot columns a client may write. Default: the ones the relation declares. */
  pivotColumns?: readonly string[];
}

export type RelationEndpoints = Readonly<Record<string, RelationEndpointOptions>>;

/** Parent id from the route; `null` is the authenticated user. */
export type ParentId = string | number | null;

interface Target {
  readonly name: string;
  readonly options: RelationEndpointOptions;
  readonly relation: RelationDefinition;
  readonly model: ModelDefinition;
  readonly parentKey: unknown;
  readonly scope: ReadScope;
  readonly service: ResourceService;
}

type ManyToMany = Target & { readonly pivot: PivotDefinition };

/** Relation, pivot and nested export operations of one resource. */
export class RelationService {
  constructor(
    private readonly parent: ResourceService,
    private readonly endpoints: RelationEndpoints,
    /** Named in the error about a relation that is not configured. */
    private readonly owner = parent.constructor.name,
  ) {}

  /** Related model of a configured relation. */
  relatedModel(name: string): ModelDefinition {
    return this.definition(name).relation.target();
  }

  /** Service that writes the related records. */
  relatedService(name: string): ResourceService {
    return new ResourceService(this.parent.runtime, this.relatedModel(name).ref);
  }

  /** Whether the relation's plain write routes attach and detach. */
  writesLinks(name: string): boolean {
    return this.definition(name).options.writes === 'links';
  }

  async list(name: string, parentId: ParentId, params: ReadParams, request: RequestContext): Promise<Row> {
    this.assertLoadable(name, params);
    const target = await this.target(name, parentId, request);
    const { reader, runtime } = this.parent;
    const options = { endpoint: 'relation', scope: target.scope } as const;
    const prepared = await reader.prepare(target.model, params, request, options);
    if (prepared.aggregate) return { data: await reader.aggregate(prepared) };
    const page = parseOptionalPagination(params.pagination, target.model.perPage, runtime.config.filtering);
    // RGC applies `select` to relation lists only when it pages or aggregates them.
    const whole = !page && prepared.metrics.length === 0;
    const read = whole ? { ...prepared, columns: plainRead(target.model).columns } : prepared;
    return envelope(await reader.read(read, page, request), request, 'relation');
  }

  async show(
    name: string,
    parentId: ParentId,
    relatedId: unknown,
    params: ReadParams,
    request: RequestContext,
  ): Promise<Row> {
    rejectAggregates({ ...params }, 'relation detail');
    this.assertLoadable(name, params);
    const target = await this.target(name, parentId, request);
    const { reader } = this.parent;
    const options = { endpoint: 'relation', scope: target.scope, single: true } as const;
    const prepared = await reader.prepare(target.model, params, request, options);
    const record = await reader.first({ ...prepared, where: recordsWith(target.model, [parseKey(target.model, relatedId)]) });
    if (!record) throw relatedNotFound(target, relatedId);
    return serializeRecord(record);
  }

  async exportTable(
    name: string,
    parentId: ParentId,
    params: ReadParams,
    request: RequestContext,
  ): Promise<ExportTable> {
    rejectAggregates({ ...params }, 'relation export');
    this.assertLoadable(name, params);
    const target = await this.target(name, parentId, request);
    const { reader } = this.parent;
    const options = { endpoint: 'relation', scope: target.scope } as const;
    const prepared = await reader.prepare(target.model, params, request, options);
    const { records } = await reader.read({ ...prepared, columns: plainRead(target.model).columns }, null, request);
    return {
      title: 'Worksheet',
      columns: exportColumns(target.model, params.columns, params.select),
      rows: records.map(serializeRecord),
    };
  }

  async create(
    name: string,
    parentId: ParentId,
    body: unknown,
    bulk: boolean,
    request: RequestContext,
  ): Promise<Row> {
    const target = await this.target(name, parentId, request);
    const data = this.data(target, body, bulk);
    const items = (bulk ? records(data) : [data]).map((item) => target.service.fillable(item, request));
    return this.write(target, async (tx) => {
      const models: Row[] = [];
      for (const values of items) {
        const { row, result } = await target.service.insert(
          { ...values, ...ownership(target) },
          tx(target.model.connection),
        );
        if (target.relation.pivot) {
          await this.parent.runtime.adapter.pivots.attach(
            target.relation,
            target.parentKey,
            [{ id: row[target.relation.foreignKey], values: {} }],
            tx(target.relation.pivot.connection),
          );
        }
        models.push(result.model);
      }
      return bulk ? { success: true, models } : { success: true, model: models[0] };
    });
  }

  async update(
    name: string,
    parentId: ParentId,
    relatedId: unknown,
    body: unknown,
    request: RequestContext,
  ): Promise<Row> {
    const target = await this.target(name, parentId, request);
    const values = this.changes(target, this.data(target, body, false), request);
    return this.write(target, async (tx) => {
      const [record] = await this.find(target, [relatedId], tx);
      if (!record) throw relatedNotFound(target, relatedId);
      const saved = await target.service.save(record, values, tx(target.model.connection));
      return { success: true, model: serializeRecord(saved) };
    });
  }

  /** Updates the records that belong to the parent and reports the ids that do not. */
  async updateMany(name: string, parentId: ParentId, body: unknown, request: RequestContext): Promise<Row> {
    const target = await this.target(name, parentId, request);
    const items = target.service
      .keyedItems(this.data(target, body, true))
      .map(({ id, item }) => ({ id, values: this.changes(target, item, request) }));
    return this.write(target, async (tx) => {
      const ids = items.map(({ id }) => id);
      const found = byKey(target.model, await this.find(target, ids, tx));
      const models: Row[] = [];
      for (const { id, values } of items) {
        const record = found.get(keyText(target.model, parseKey(target.model, id)));
        if (record) {
          models.push(serializeRecord(await target.service.save(record, values, tx(target.model.connection))));
        }
      }
      const missing = ids.filter((id) => !found.has(keyText(target.model, parseKey(target.model, id))));
      return {
        success: missing.length === 0,
        ...(models.length ? { models } : {}),
        ...(missing.length ? { error: bulkNotFound(target, missing) } : {}),
      };
    });
  }

  async delete(name: string, parentId: ParentId, relatedId: unknown, request: RequestContext): Promise<Row> {
    const target = await this.target(name, parentId, request);
    return this.write(target, async (tx) => {
      const [record] = await this.find(target, [relatedId], tx);
      if (!record) throw relatedNotFound(target, relatedId);
      await this.unlink(target, [record], tx);
      return { success: true, model: serializeRecord(record) };
    });
  }

  async deleteMany(name: string, parentId: ParentId, body: unknown, request: RequestContext): Promise<Row> {
    const target = await this.target(name, parentId, request);
    const { model } = target;
    const keys = uniqueRecordKeys(
      model,
      this.ids(target, body).map((id) => {
        const linked = isRecord(id) && model.keyColumns.length === 1 && (id[model.primaryKey] ?? null) === null;
        return parseKey(model, linked ? id[target.relation.pivot?.relatedKey ?? ''] : id);
      }),
    );
    return this.write(target, async (tx) => {
      const found = await this.find(target, keys, tx);
      const known = byKey(model, found);
      const missing = keys
        .filter((key) => !known.has(keyText(model, key)))
        .map((key) => (model.keyColumns.length === 1 ? key[model.primaryKey] : key));
      if (found.length) await this.unlink(target, found, tx);
      return {
        success: missing.length === 0,
        models: found.map(serializeRecord),
        ...(missing.length ? { error: bulkNotFound(target, missing) } : {}),
      };
    });
  }

  /** Links existing records: adds, replaces the whole set (`sync`) or flips each one (`toggle`). */
  async attach(
    name: string,
    parentId: ParentId,
    body: unknown,
    mode: AttachMode,
    request: RequestContext,
  ): Promise<Row> {
    const target = await this.manyToMany(name, parentId, request, 'attachRelation');
    const { pivots } = this.parent.runtime.adapter;
    const { relation, parentKey, pivot } = target;
    const entries = this.entries(target, this.data(target, body, mode !== 'single'), mode === 'single');
    await this.assertRelatedExist(target, entries);
    return this.write(
      target,
      async (tx) => {
        const handle = tx(pivot.connection);
        if (mode === 'single' || mode === 'bulk') {
          await pivots.attach(relation, parentKey, entries, handle);
          return { attached: entries.map((entry) => entry.id) };
        }
        const current = (await pivots.links(relation, { parentKeys: [parentKey] }, handle)).map((link) => link.relatedKey);
        const linked = new Set(current.map(keyOf));
        const requested = new Set(entries.map((entry) => keyOf(entry.id)));
        const added = entries.filter((entry) => !linked.has(keyOf(entry.id)));
        const removed = current.filter((id) => requested.has(keyOf(id)) === (mode === 'toggle'));
        if (removed.length) await pivots.detach(relation, parentKey, removed, handle);
        if (added.length) await pivots.attach(relation, parentKey, added, handle);
        const attached = added.map((entry) => entry.id);
        if (mode === 'toggle') return { attached, detached: removed };
        const updated: unknown[] = [];
        for (const { id, values } of entries) {
          if (!linked.has(keyOf(id)) || Object.keys(values).length === 0) continue;
          if (await pivots.update(relation, parentKey, id, values, handle)) updated.push(id);
        }
        return { attached, detached: removed, updated };
      },
      [pivot.connection],
    );
  }

  async detach(name: string, parentId: ParentId, ids: readonly unknown[], request: RequestContext): Promise<Row> {
    const target = await this.manyToMany(name, parentId, request, 'detachRelation');
    const { relation, parentKey, pivot } = target;
    const keys = uniqueKeys(ids.map((id) => this.relatedKey(target, id)));
    return this.write(
      target,
      async (tx) => ({
        detached: keys.length
          ? await this.parent.runtime.adapter.pivots.detach(relation, parentKey, keys, tx(pivot.connection))
          : 0,
      }),
      [pivot.connection],
    );
  }

  async detachMany(name: string, parentId: ParentId, body: unknown, request: RequestContext): Promise<Row> {
    const target = await this.manyToMany(name, parentId, request, 'detachRelation');
    const { foreignKey } = target.relation;
    const ids = this.ids(target, body).map((id) => (isRecord(id) ? (id[target.pivot.relatedKey] ?? id[foreignKey]) : id));
    return this.detach(name, parentId, ids, request);
  }

  /** Changes the pivot of one link and returns the related record with it: `{}` when there is no link, as Laravel. */
  async updatePivot(
    name: string,
    parentId: ParentId,
    relatedId: unknown,
    body: unknown,
    request: RequestContext,
  ): Promise<Row> {
    const target = await this.manyToMany(name, parentId, request, 'updatePivotRelation');
    const data = this.data(target, body, false);
    const entry = { id: this.relatedKey(target, relatedId), values: this.pivotValues(target, isRecord(data) ? data : {}) };
    const [record] = await this.savePivots(target, [entry]);
    return record ?? {};
  }

  /** One record per item, `null` where there is no link. */
  async updatePivots(
    name: string,
    parentId: ParentId,
    body: unknown,
    request: RequestContext,
  ): Promise<(Row | null)[]> {
    const target = await this.manyToMany(name, parentId, request, 'updatePivotRelation');
    return this.savePivots(target, this.entries(target, records(this.data(target, body, true)), false));
  }

  private savePivots(target: ManyToMany, entries: readonly PivotEntry[]): Promise<(Row | null)[]> {
    const { pivots } = this.parent.runtime.adapter;
    return this.write(target, async (tx) => {
      const handle = tx(target.pivot.connection);
      for (const { id, values } of entries) {
        if (Object.keys(values).length) await pivots.update(target.relation, target.parentKey, id, values, handle);
      }
      const found = new Map(
        (await this.findByLink(target, entries.map((entry) => entry.id), tx)).map((record) => [
          keyOf(record.values[target.relation.foreignKey]),
          record,
        ]),
      );
      return entries.map(({ id }) => {
        const record = found.get(keyOf(id));
        return record ? serializeRecord(record) : null;
      });
    });
  }

  // ── Resolution ──────────────────────────────────────────────────────────────

  private definition(name: string): { options: RelationEndpointOptions; relation: RelationDefinition } {
    const options = Object.prototype.hasOwnProperty.call(this.endpoints, name) ? this.endpoints[name] : undefined;
    const relation = options && this.parent.model.relations[options.relation ?? name];
    if (!options || !relation) throw badRequest(`Relation '${name}' is not configured on ${this.owner}`);
    return { options, relation };
  }

  /** Refuses too deep a path before the parent is read. */
  private assertLoadable(name: string, { relations }: ReadParams): void {
    parseRelations(relations, this.relatedModel(name), this.parent.runtime.config.filtering);
  }

  private async target(name: string, parentId: ParentId, request: RequestContext): Promise<Target> {
    const { options, relation } = this.definition(name);
    const { runtime, model: parent } = this.parent;
    const id = parentId ?? this.userId(name, request);
    const record = await this.parent.reader.first({
      ...plainRead(parent),
      where: recordsWith(parent, [parseKey(parent, id)]),
    });
    if (!record) throw notFound(`${parent.name} with id ${id} not found`);
    const model = relation.target();
    const parentKey = record.values[relation.localKey];
    return {
      name,
      options,
      relation,
      model,
      parentKey,
      scope: scopeOf(parent, relation, parentKey),
      service: new ResourceService(runtime, model.ref),
    };
  }

  /** The caller's own id, valid as a parent only when the parent model is the user model. */
  private userId(name: string, request: RequestContext): string | number {
    const { userModel } = this.parent.runtime;
    if (request.userId === null) throw notFound('Authenticated user not found');
    if (userModel === null || this.parent.runtime.adapter.metadata.describe(userModel) !== this.parent.model) {
      throw badRequest(`Relation '${name}' needs the id of its ${this.parent.model.name}.`);
    }
    return request.userId;
  }

  private async manyToMany(
    name: string,
    parentId: ParentId,
    request: RequestContext,
    method: string,
  ): Promise<ManyToMany> {
    if (!this.definition(name).relation.pivot) {
      throw badRequest(
        `${method}() can only be used with many-to-many relations. ` +
          'Configure the relation in $manyToManyConfig instead of $oneToManyConfig.',
      );
    }
    const target = await this.target(name, parentId, request);
    return { ...target, pivot: target.relation.pivot as PivotDefinition };
  }

  /** One transaction per connection the write touches; see {@link runInTransactions}. */
  private write<T>(
    target: Target,
    work: (tx: (connection: string) => TransactionHandle) => Promise<T>,
    connections = [target.model.connection, target.relation.pivot?.connection ?? target.model.connection],
  ): Promise<T> {
    return runInTransactions(this.parent.runtime.adapter, connections, async (tx) => {
      const result = await work(tx);
      const [first = target.model.connection] = connections;
      // Links are part of what both sides show.
      target.service.invalidateAfterCommit(tx(first));
      this.parent.invalidateAfterCommit(tx(first));
      return result;
    });
  }

  /** Related records by id. */
  private find(
    target: Target,
    ids: readonly unknown[],
    tx: (connection: string) => TransactionHandle,
  ): Promise<LoadedRecord[]> {
    const { model } = target;
    const where = recordsWith(
      model,
      ids.map((id) => parseKey(model, id)),
    );
    return this.fetch(target, where, tx);
  }

  private findByLink(
    target: Target,
    keys: readonly unknown[],
    tx: (connection: string) => TransactionHandle,
  ): Promise<LoadedRecord[]> {
    return this.fetch(target, keysIn(target.relation.foreignKey, keys), tx);
  }

  private async fetch(
    target: Target,
    where: FilterNode | null,
    tx: (connection: string) => TransactionHandle,
  ): Promise<LoadedRecord[]> {
    const { reader } = this.parent;
    const prepared = { ...plainRead(target.model, target.scope), where };
    const handle = tx(target.model.connection);
    return reader.fetch(prepared, { where: await reader.resolveWhere(prepared, handle) }, handle);
  }

  private async unlink(
    target: Target,
    found: readonly LoadedRecord[],
    tx: (connection: string) => TransactionHandle,
  ): Promise<void> {
    const { relation } = target;
    if (relation.pivot) {
      const keys = found.map((record) => record.values[relation.foreignKey]);
      await this.parent.runtime.adapter.pivots.detach(relation, target.parentKey, keys, tx(relation.pivot.connection));
    }
    if (target.options.deleteRelated ?? true) await target.service.remove(found, tx(target.model.connection));
  }

  // ── Payloads ────────────────────────────────────────────────────────────────

  private data(target: Target, body: unknown, bulk: boolean): unknown {
    if (!isRecord(body)) return body;
    const { dataKey } = target.options;
    const configured = dataKey === undefined ? [] : typeof dataKey === 'string' ? [dataKey] : dataKey;
    // A single record may have a column named like the relation, so only lists are looked up by name.
    const names = bulk ? [target.name, target.relation.name, ...entityKeys(target.model.modelKey)] : [];
    for (const key of [...configured, ...names]) {
      if (Object.prototype.hasOwnProperty.call(body, key) && body[key] !== null) return body[key];
    }
    return Object.fromEntries(Object.entries(body).filter(([key]) => key !== '_relation' && key !== '_scenario'));
  }

  /** Changes to a related record. It stays with its parent unless the endpoint lets clients move it. */
  private changes(target: Target, data: unknown, request: RequestContext): Row {
    const values = target.service.fillable(data, request);
    const { relation, options } = target;
    const owned = Object.keys(options.reparent ? (relation.constraints ?? {}) : ownership(target));
    return Object.fromEntries(Object.entries(values).filter(([name]) => !owned.includes(name)));
  }

  private ids(target: Target, body: unknown): unknown[] {
    const data = this.data(target, body, true);
    const plural = target.relation.pivot && `${target.relation.pivot.relatedKey}s`;
    let ids: unknown = data;
    if (isRecord(data)) ids = data[plural ?? 'ids'] ?? data['ids'] ?? Object.values(data).flat();
    if (!isList(ids)) throw badRequest('The request must carry a list of ids.');
    return ids;
  }

  /** Links in any accepted form: ids, objects with the related key or `id`, or an `{id: pivot}` map. */
  private entries(target: ManyToMany, data: unknown, single: boolean): PivotEntry[] {
    const list: unknown[] = single ? [data] : isList(data) ? data : isRecord(data) ? mapEntries(target, data) : [];
    if (!single && !isList(data) && !isRecord(data)) throw badRequest('The request must carry a list of ids.');
    const entries = new Map<string, PivotEntry>();
    for (const item of list) {
      const { relatedKey } = target.pivot;
      const id = isRecord(item) ? (item[relatedKey] ?? item['id']) : item;
      if (id === null || id === undefined || id === '') throw badRequest(`The '${relatedKey}' of each link is required.`);
      const key = this.relatedKey(target, id);
      entries.set(keyOf(key), { id: key, values: this.pivotValues(target, isRecord(item) ? item : {}) });
    }
    return [...entries.values()];
  }

  /** Only whitelisted pivot columns, and never the keys that say who is linked to whom. */
  private pivotValues(target: ManyToMany, item: Row): Row {
    const { pivot, options } = target;
    const allowed = options.pivotColumns?.length ? options.pivotColumns : pivot.columns;
    const fixed = [pivot.parentKey, pivot.relatedKey, ...Object.keys(pivot.constraints ?? {})];
    return Object.fromEntries(
      Object.entries(item).filter(([name]) => allowed.includes(name) && !fixed.includes(name)),
    );
  }

  private relatedKey(target: Target, id: unknown): unknown {
    return keyValue(target.model, target.relation.foreignKey, id);
  }

  /** No foreign key can span connections, so the core checks what the database cannot. */
  private async assertRelatedExist(target: ManyToMany, entries: readonly PivotEntry[]): Promise<void> {
    if (!crossesConnection(this.parent.model, target.relation) || entries.length === 0) return;
    const { reader } = this.parent;
    const ids = entries.map((entry) => entry.id);
    const { foreignKey } = target.relation;
    const plan = { ...plainRead(target.model), where: keysIn(foreignKey, ids) };
    const found = await reader.fetch(plan, { where: await reader.resolveWhere(plan) });
    const known = new Set(found.map((record) => keyOf(record.values[foreignKey])));
    const missing = ids.filter((id) => !known.has(keyOf(id)));
    if (missing.length) throw badRequest(`The following IDs do not exist: ${missing.map(keyOf).join(', ')}`);
  }
}

/** Columns that tie a related record to its parent. */
function ownership({ relation, parentKey }: Target): Row {
  return { ...relation.constraints, ...(relation.pivot ? {} : { [relation.foreignKey]: parentKey }) };
}

function records(data: unknown): unknown[] {
  if (!isList(data)) throw badRequest('The request must carry a list of records.');
  return data;
}

/** `{"1": {"position": 3}, "2": {}}`: ids as keys, pivot values as values. */
function mapEntries(target: ManyToMany, data: Row): unknown[] {
  return Object.entries(data).map(([id, values]) => ({
    ...(isRecord(values) ? values : {}),
    [target.pivot.relatedKey]: id,
  }));
}

function byKey(model: ModelDefinition, found: readonly LoadedRecord[]): Map<string, LoadedRecord> {
  return new Map(found.map((record) => [keyText(model, record.values), record]));
}

function relatedNotFound(target: Target, id: unknown): CoreHttpException {
  const message = `${target.model.name} with id ${keyOf(id)} not found in relation '${target.name}'`;
  return new CoreHttpException(404, message, {
    success: false,
    error: {
      message,
      relation: target.name,
      id,
      suggested_fix:
        `Verify the resource exists via GET on the '${target.name}' endpoint` +
        ' before performing write operations on it.',
    },
  });
}

function bulkNotFound(target: Target, ids: readonly unknown[]): Row {
  return {
    message:
      `${ids.length} ${target.model.name} record(s) not found in relation '${target.name}'` +
      `: [${ids.map(keyOf).join(', ')}]`,
    relation: target.name,
    not_found_ids: ids,
    suggested_fix:
      `Fetch the current list via GET on the '${target.name}' endpoint` +
      ' to obtain valid IDs, then retry with only the existing records.',
  };
}
