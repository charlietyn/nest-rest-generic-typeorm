import {
  Delete,
  Get,
  HttpCode,
  Param,
  Patch,
  Post,
  Put,
  Req,
  Res,
  StreamableFile,
} from '@nestjs/common';
import { attachMode, RELATION_PARAMETER, RestEndpoint } from './abilities.js';
import type { AttachMode, RestEndpointMetadata } from './abilities.js';
import { badRequest, notFound } from './errors.js';
import { contentDisposition, csvOf, exportFilename } from './export.js';
import type { ExportTable } from './export.js';
import { entityKeys, expandBrackets, readParams, resolveBulkIds } from './read-params.js';
import type { ReadParams } from './read-params.js';
import { RelationService } from './relation-service.js';
import type { ParentId, RelationEndpoints } from './relation-service.js';
import type { HttpRequest, RequestContext } from './request-context.js';
import { assertReadableBody, assertUtf8Query } from './request-input.js';
import type { ValidationInput } from './request-validator.js';
import type { ResourceService } from './resource-service.js';
import { isRecord, text } from './values.js';

export type RestOperation = 'list' | 'read' | 'create' | 'update' | 'delete';

/** What a handler needs of Express' response or Fastify's reply. */
interface HttpStatus {
  status(code: number): unknown;
}

export interface RestControllerOptions {
  /** Relations served under `/:parent_id/:relation`. None by default. */
  relations?: RelationEndpoints;
  /** Operations the resource offers; the routes of the others answer 404. All by default. */
  operations?: readonly RestOperation[];
}

type RelationAbility = 'read' | 'add' | 'update' | 'delete';

const relationRead = (action: string): RestEndpointMetadata => ({
  action,
  abilities: ['read', 'manage'],
  relation: RELATION_PARAMETER,
});

const relationWrite = <const Scenario extends string>(action: string, ability: RelationAbility, scenario: Scenario) =>
  ({ action, abilities: [ability, 'manage'], relation: RELATION_PARAMETER, scenario }) satisfies RestEndpointMetadata;

/** What each handler does. Guards, route catalogues and validation all read it from here. */
export const REST_ENDPOINTS = {
  index: { action: 'index', abilities: ['index'] },
  one: { action: 'one', abilities: ['index'] },
  show: { action: 'show', abilities: ['show'] },
  store: { action: 'store', abilities: ['store'], scenario: 'create', bulkScenario: 'bulk_create' },
  update: { action: 'update', abilities: ['update'], scenario: 'update' },
  destroy: { action: 'destroy', abilities: ['destroy'] },
  validate: { action: 'validate', abilities: ['store', 'update'], scenario: 'create', bulkScenario: 'bulk_create' },
  bulkUpdate: { action: 'bulk-update', abilities: ['update'], scenario: 'bulk_update' },
  exportExcel: { action: 'export-excel', abilities: ['export'] },
  exportPdf: { action: 'export-pdf', abilities: ['export'] },
  deleteById: { action: 'delete-by-id', abilities: ['destroy'] },
  restore: { action: 'restore', abilities: ['restore'] },
  restoreMultiple: { action: 'restore-multiple', abilities: ['restore'] },
  forceDelete: { action: 'force-delete', abilities: ['force-delete'] },
  forceDeleteMultiple: { action: 'force-delete-multiple', abilities: ['force-delete'] },
  relationList: relationRead('list'),
  relationShow: relationRead('show'),
  relationExportExcel: relationRead('export-excel'),
  relationExportPdf: relationRead('export-pdf'),
  relationCreate: relationWrite('create', 'add', 'create'),
  relationBulkCreate: relationWrite('bulk-create', 'add', 'bulk_create'),
  relationUpdate: relationWrite('update', 'update', 'update'),
  relationBulkUpdate: relationWrite('bulk-update', 'update', 'bulk_update'),
  relationDelete: relationWrite('delete', 'delete', 'delete'),
  relationBulkDelete: relationWrite('bulk-delete', 'delete', 'bulk_delete'),
  attach: { ...relationWrite('attach', 'add', 'attach'), selectsMode: true },
  bulkAttach: relationWrite('bulk-attach', 'add', 'bulk_attach'),
  sync: { action: 'sync', abilities: ['manage'], relation: RELATION_PARAMETER, scenario: 'sync' },
  toggle: { action: 'toggle', abilities: ['manage'], relation: RELATION_PARAMETER, scenario: 'toggle' },
  detach: relationWrite('detach', 'delete', 'detach'),
  bulkDetach: relationWrite('bulk-detach', 'delete', 'bulk_detach'),
  updatePivot: relationWrite('update-pivot', 'update', 'update_pivot'),
  bulkUpdatePivot: relationWrite('bulk-update-pivot', 'update', 'bulk_update_pivot'),
} as const satisfies Record<string, RestEndpointMetadata>;

const ATTACH_SCENARIOS: Readonly<Record<AttachMode, string>> = {
  single: 'attach',
  bulk: 'bulk_attach',
  sync: 'sync',
  toggle: 'toggle',
};

const EXPORTS = {
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pdf: 'application/pdf',
} as const;

/**
 * Every endpoint of a REST resource, with the paths, statuses and bodies of the
 * Laravel library. Extend it with `@Controller('products')`.
 *
 * Literal paths are declared before the ones with parameters: Nest matches in
 * declaration order.
 */
export abstract class RestController {
  protected readonly relations: RelationService;
  private readonly operations: ReadonlySet<RestOperation> | null;

  constructor(
    protected readonly service: ResourceService,
    options: RestControllerOptions = {},
  ) {
    this.relations = new RelationService(service, options.relations ?? {}, this.constructor.name);
    this.operations = options.operations ? new Set(options.operations) : null;
  }

  // ── Resource ────────────────────────────────────────────────────────────────

  @Get()
  @RestEndpoint(REST_ENDPOINTS.index)
  index(@Req() request: HttpRequest): Promise<unknown> {
    this.allow('list', request);
    return this.service.list(this.params(request), this.context(request));
  }

  @Get('one')
  @RestEndpoint(REST_ENDPOINTS.one)
  one(@Req() request: HttpRequest): Promise<unknown> {
    this.allow('list', request);
    return this.service.getOne(this.params(request), this.context(request));
  }

  @Get('export-excel')
  @RestEndpoint(REST_ENDPOINTS.exportExcel)
  async exportExcel(@Req() request: HttpRequest): Promise<StreamableFile> {
    this.allow('list', request);
    const table = await this.service.exportTable(this.params(request), this.context(request), 'exportExcel');
    return this.file(table, 'xlsx', 'excel.xlsx');
  }

  @Get('export-pdf')
  @RestEndpoint(REST_ENDPOINTS.exportPdf)
  async exportPdf(@Req() request: HttpRequest): Promise<StreamableFile> {
    this.allow('list', request);
    const table = await this.service.exportTable(this.params(request), this.context(request), 'exportPdf');
    return this.file(table, 'pdf', 'pdf_file.pdf');
  }

  @Post()
  @HttpCode(200)
  @RestEndpoint(REST_ENDPOINTS.store)
  async store(@Req() request: HttpRequest): Promise<unknown> {
    this.allow('create', request);
    const payload = await this.validated(request, this.creationScenario(REST_ENDPOINTS.store, request.body));
    return this.service.create(payload, this.context(request));
  }

  /** Checks a payload against the rules of a create, without writing. */
  @Post('validate')
  @HttpCode(200)
  @RestEndpoint(REST_ENDPOINTS.validate)
  async validate(@Req() request: HttpRequest): Promise<unknown> {
    this.allow('create', request);
    await this.validated(request, this.creationScenario(REST_ENDPOINTS.validate, request.body));
    return { success: true };
  }

  @Post('bulk-update')
  @HttpCode(200)
  @RestEndpoint(REST_ENDPOINTS.bulkUpdate)
  async bulkUpdate(@Req() request: HttpRequest): Promise<unknown> {
    this.allow('update', request);
    const payload = await this.validated(request, REST_ENDPOINTS.bulkUpdate.scenario);
    return this.service.updateMany(this.service.bulkUpdateItems(payload), this.context(request));
  }

  @Delete('delete-by-id')
  @RestEndpoint(REST_ENDPOINTS.deleteById)
  async deleteById(@Req() request: HttpRequest): Promise<unknown> {
    this.allow('delete', request);
    return this.service.destroyMany(this.bulkIds(request));
  }

  @Post('restore')
  @HttpCode(200)
  @RestEndpoint(REST_ENDPOINTS.restoreMultiple)
  async restoreMultiple(@Req() request: HttpRequest): Promise<unknown> {
    this.allowSoftDelete(request);
    return this.service.restoreMany(this.bulkIds(request));
  }

  @Delete('force-delete')
  @RestEndpoint(REST_ENDPOINTS.forceDeleteMultiple)
  async forceDeleteMultiple(@Req() request: HttpRequest): Promise<unknown> {
    this.allowSoftDelete(request);
    return this.service.forceDeleteMany(this.bulkIds(request));
  }

  @Get(':id')
  @RestEndpoint(REST_ENDPOINTS.show)
  show(@Req() request: HttpRequest, @Param('id') id: string): Promise<unknown> {
    this.allow('read', request);
    return this.service.show(id, this.params(request), this.context(request));
  }

  @Put(':id')
  @RestEndpoint(REST_ENDPOINTS.update)
  async update(@Req() request: HttpRequest, @Param('id') id: string): Promise<unknown> {
    this.allow('update', request);
    const payload = await this.validated(request, REST_ENDPOINTS.update.scenario, { id });
    return this.service.update(id, payload, this.context(request));
  }

  @Patch(':id')
  @RestEndpoint(REST_ENDPOINTS.update)
  patch(@Req() request: HttpRequest, @Param('id') id: string): Promise<unknown> {
    return this.update(request, id);
  }

  @Delete(':id')
  @RestEndpoint(REST_ENDPOINTS.destroy)
  async destroy(@Req() request: HttpRequest, @Param('id') id: string): Promise<unknown> {
    this.allow('delete', request);
    return this.service.destroy(id);
  }

  @Post(':id/restore')
  @HttpCode(200)
  @RestEndpoint(REST_ENDPOINTS.restore)
  async restore(@Req() request: HttpRequest, @Param('id') id: string): Promise<unknown> {
    this.allowSoftDelete(request);
    return this.service.restore(id);
  }

  @Delete(':id/force-delete')
  @RestEndpoint(REST_ENDPOINTS.forceDelete)
  async forceDelete(@Req() request: HttpRequest, @Param('id') id: string): Promise<unknown> {
    this.allowSoftDelete(request);
    return this.service.forceDelete(id);
  }

  // ── Relations ───────────────────────────────────────────────────────────────

  @Get(':parent_id/:relation/export/excel')
  @RestEndpoint(REST_ENDPOINTS.relationExportExcel)
  relationExportExcel(
    @Req() request: HttpRequest,
    @Param('parent_id') parentId: string,
    @Param('relation') relation: string,
  ): Promise<StreamableFile> {
    return this.exportRelation(request, relation, parentId, 'xlsx');
  }

  @Get(':parent_id/:relation/export/pdf')
  @RestEndpoint(REST_ENDPOINTS.relationExportPdf)
  relationExportPdf(
    @Req() request: HttpRequest,
    @Param('parent_id') parentId: string,
    @Param('relation') relation: string,
  ): Promise<StreamableFile> {
    return this.exportRelation(request, relation, parentId, 'pdf');
  }

  @Get(':parent_id/:relation')
  @RestEndpoint(REST_ENDPOINTS.relationList)
  relationList(
    @Req() request: HttpRequest,
    @Param('parent_id') parentId: string,
    @Param('relation') relation: string,
  ): Promise<unknown> {
    return this.listRelation(request, relation, parentId);
  }

  @Get(':parent_id/:relation/:related_id')
  @RestEndpoint(REST_ENDPOINTS.relationShow)
  relationShow(
    @Req() request: HttpRequest,
    @Param('parent_id') parentId: string,
    @Param('relation') relation: string,
    @Param('related_id') relatedId: string,
  ): Promise<unknown> {
    return this.showRelation(request, relation, parentId, relatedId);
  }

  @Post(':parent_id/:relation')
  @RestEndpoint(REST_ENDPOINTS.relationCreate)
  relationCreate(
    @Req() request: HttpRequest,
    @Param('parent_id') parentId: string,
    @Param('relation') relation: string,
    @Res({ passthrough: true }) response: HttpStatus,
  ): Promise<unknown> {
    if (this.relations.writesLinks(relation)) response.status(200);
    return this.createRelation(request, relation, parentId, false);
  }

  @Post(':parent_id/:relation/bulk')
  @RestEndpoint(REST_ENDPOINTS.relationBulkCreate)
  relationBulkCreate(
    @Req() request: HttpRequest,
    @Param('parent_id') parentId: string,
    @Param('relation') relation: string,
    @Res({ passthrough: true }) response: HttpStatus,
  ): Promise<unknown> {
    if (this.relations.writesLinks(relation)) response.status(200);
    return this.createRelation(request, relation, parentId, true);
  }

  /** `_scenario` selects `attach` (default), `bulk_attach`, `sync` or `toggle`. */
  @Post(':parent_id/:relation/attach')
  @HttpCode(200)
  @RestEndpoint(REST_ENDPOINTS.attach)
  async attach(
    @Req() request: HttpRequest,
    @Param('parent_id') parentId: string,
    @Param('relation') relation: string,
  ): Promise<unknown> {
    return this.attachRelation(request, relation, parentId, attachMode(request));
  }

  @Post(':parent_id/:relation/attach/bulk')
  @HttpCode(200)
  @RestEndpoint(REST_ENDPOINTS.bulkAttach)
  bulkAttach(
    @Req() request: HttpRequest,
    @Param('parent_id') parentId: string,
    @Param('relation') relation: string,
  ): Promise<unknown> {
    return this.attachRelation(request, relation, parentId, 'bulk');
  }

  @Post(':parent_id/:relation/sync')
  @HttpCode(200)
  @RestEndpoint(REST_ENDPOINTS.sync)
  sync(
    @Req() request: HttpRequest,
    @Param('parent_id') parentId: string,
    @Param('relation') relation: string,
  ): Promise<unknown> {
    return this.attachRelation(request, relation, parentId, 'sync');
  }

  @Post(':parent_id/:relation/toggle')
  @HttpCode(200)
  @RestEndpoint(REST_ENDPOINTS.toggle)
  toggle(
    @Req() request: HttpRequest,
    @Param('parent_id') parentId: string,
    @Param('relation') relation: string,
  ): Promise<unknown> {
    return this.attachRelation(request, relation, parentId, 'toggle');
  }

  @Put(':parent_id/:relation/bulk')
  @RestEndpoint(REST_ENDPOINTS.relationBulkUpdate)
  relationBulkUpdate(
    @Req() request: HttpRequest,
    @Param('parent_id') parentId: string,
    @Param('relation') relation: string,
  ): Promise<unknown> {
    return this.updateRelations(request, relation, parentId);
  }

  @Put(':parent_id/:relation/pivot/bulk')
  @RestEndpoint(REST_ENDPOINTS.bulkUpdatePivot)
  async bulkUpdatePivot(
    @Req() request: HttpRequest,
    @Param('parent_id') parentId: string,
    @Param('relation') relation: string,
  ): Promise<unknown> {
    const payload = await this.validatedRelation(request, relation, parentId, REST_ENDPOINTS.bulkUpdatePivot.scenario);
    return this.relations.updatePivots(relation, parentId, payload, this.context(request));
  }

  @Put(':parent_id/:relation/:related_id/pivot')
  @RestEndpoint(REST_ENDPOINTS.updatePivot)
  async updatePivot(
    @Req() request: HttpRequest,
    @Param('parent_id') parentId: string,
    @Param('relation') relation: string,
    @Param('related_id') relatedId: string,
  ): Promise<unknown> {
    const payload = await this.validatedRelation(request, relation, parentId, REST_ENDPOINTS.updatePivot.scenario, relatedId);
    return this.relations.updatePivot(relation, parentId, relatedId, payload, this.context(request));
  }

  @Put(':parent_id/:relation/:related_id')
  @RestEndpoint(REST_ENDPOINTS.relationUpdate)
  relationUpdate(
    @Req() request: HttpRequest,
    @Param('parent_id') parentId: string,
    @Param('relation') relation: string,
    @Param('related_id') relatedId: string,
  ): Promise<unknown> {
    return this.updateRelation(request, relation, parentId, relatedId);
  }

  @Delete(':parent_id/:relation/detach/bulk')
  @RestEndpoint(REST_ENDPOINTS.bulkDetach)
  async bulkDetach(
    @Req() request: HttpRequest,
    @Param('parent_id') parentId: string,
    @Param('relation') relation: string,
  ): Promise<unknown> {
    return this.detachRelations(request, relation, parentId);
  }

  @Delete(':parent_id/:relation/detach/:related_id')
  @RestEndpoint(REST_ENDPOINTS.detach)
  async detach(
    @Req() request: HttpRequest,
    @Param('parent_id') parentId: string,
    @Param('relation') relation: string,
    @Param('related_id') relatedId: string,
  ): Promise<unknown> {
    return this.detachRelation(request, relation, parentId, relatedId);
  }

  @Delete(':parent_id/:relation/bulk')
  @RestEndpoint(REST_ENDPOINTS.relationBulkDelete)
  relationBulkDelete(
    @Req() request: HttpRequest,
    @Param('parent_id') parentId: string,
    @Param('relation') relation: string,
  ): Promise<unknown> {
    return this.deleteRelations(request, relation, parentId);
  }

  @Delete(':parent_id/:relation/:related_id')
  @RestEndpoint(REST_ENDPOINTS.relationDelete)
  relationDelete(
    @Req() request: HttpRequest,
    @Param('parent_id') parentId: string,
    @Param('relation') relation: string,
    @Param('related_id') relatedId: string,
  ): Promise<unknown> {
    return this.deleteRelation(request, relation, parentId, relatedId);
  }

  // ── Shared with the routes of the authenticated user's relations ────────────

  /** @internal */
  listRelation(request: HttpRequest, relation: string, parentId: ParentId): Promise<unknown> {
    return this.relations.list(relation, parentId, this.params(request, 'relation'), this.context(request));
  }

  /** @internal */
  showRelation(request: HttpRequest, relation: string, parentId: ParentId, relatedId: string): Promise<unknown> {
    return this.relations.show(relation, parentId, relatedId, this.params(request, 'relation'), this.context(request));
  }

  /** @internal */
  async exportRelation(
    request: HttpRequest,
    relation: string,
    parentId: ParentId,
    format: 'xlsx' | 'pdf',
  ): Promise<StreamableFile> {
    const query = expandBrackets(isRecord(request.query) ? request.query : {});
    const params = { ...this.params(request, 'relation'), columns: query['columns'] };
    const table = await this.relations.exportTable(relation, parentId, params, this.context(request));
    // As in Laravel, the requested extension decides: `skills.csv` is a CSV file.
    if (format === 'xlsx' && /\.csv$/i.test(text(query['filename']))) {
      const disposition = contentDisposition(exportFilename(query['filename'], 'export.csv'));
      return new StreamableFile(csvOf(table), { type: 'text/plain; charset=utf-8', disposition });
    }
    return this.file(table, format, exportFilename(query['filename'], `export.${format}`));
  }

  /** @internal */
  async createRelation(
    request: HttpRequest,
    relation: string,
    parentId: ParentId,
    bulk: boolean,
  ): Promise<unknown> {
    if (this.relations.writesLinks(relation)) {
      return this.attachRelation(request, relation, parentId, bulk ? 'bulk' : 'single');
    }
    const { scenario } = bulk ? REST_ENDPOINTS.relationBulkCreate : REST_ENDPOINTS.relationCreate;
    const payload = await this.validatedRelation(request, relation, parentId, scenario);
    return this.relations.create(relation, parentId, payload, bulk, this.context(request));
  }

  /** @internal */
  async updateRelation(
    request: HttpRequest,
    relation: string,
    parentId: ParentId,
    relatedId: string,
  ): Promise<unknown> {
    const { scenario } = REST_ENDPOINTS.relationUpdate;
    const payload = await this.validatedRelation(request, relation, parentId, scenario, relatedId);
    return this.relations.update(relation, parentId, relatedId, payload, this.context(request));
  }

  /** @internal */
  async updateRelations(request: HttpRequest, relation: string, parentId: ParentId): Promise<unknown> {
    const payload = await this.validatedRelation(request, relation, parentId, REST_ENDPOINTS.relationBulkUpdate.scenario);
    return this.relations.updateMany(relation, parentId, payload, this.context(request));
  }

  /** @internal */
  async deleteRelation(
    request: HttpRequest,
    relation: string,
    parentId: ParentId,
    relatedId: string,
  ): Promise<unknown> {
    if (this.relations.writesLinks(relation)) return this.detachRelation(request, relation, parentId, relatedId);
    await this.validatedRelation(request, relation, parentId, REST_ENDPOINTS.relationDelete.scenario, relatedId);
    return this.relations.delete(relation, parentId, relatedId, this.context(request));
  }

  /** @internal */
  async deleteRelations(request: HttpRequest, relation: string, parentId: ParentId): Promise<unknown> {
    if (this.relations.writesLinks(relation)) return this.detachRelations(request, relation, parentId);
    const payload = await this.validatedRelation(request, relation, parentId, REST_ENDPOINTS.relationBulkDelete.scenario);
    return this.relations.deleteMany(relation, parentId, payload, this.context(request));
  }

  private async attachRelation(
    request: HttpRequest,
    relation: string,
    parentId: ParentId,
    mode: AttachMode,
  ): Promise<unknown> {
    const payload = await this.validatedRelation(request, relation, parentId, ATTACH_SCENARIOS[mode]);
    return this.relations.attach(relation, parentId, payload, mode, this.context(request));
  }

  private async detachRelation(
    request: HttpRequest,
    relation: string,
    parentId: ParentId,
    relatedId: string,
  ): Promise<unknown> {
    await this.validatedRelation(request, relation, parentId, REST_ENDPOINTS.detach.scenario, relatedId);
    return this.relations.detach(relation, parentId, [relatedId], this.context(request));
  }

  private async detachRelations(request: HttpRequest, relation: string, parentId: ParentId): Promise<unknown> {
    const payload = await this.validatedRelation(request, relation, parentId, REST_ENDPOINTS.bulkDetach.scenario);
    return this.relations.detachMany(relation, parentId, payload, this.context(request));
  }

  // ── Request handling ────────────────────────────────────────────────────────

  protected context(request: HttpRequest): RequestContext {
    return this.service.runtime.requestContext(request);
  }

  protected params(request: HttpRequest, endpoint: 'resource' | 'relation' = 'resource'): ReadParams {
    assertUtf8Query(request);
    assertReadableBody(request);
    return readParams(request.query, request.body, this.service.runtime.config, endpoint);
  }

  /** Runs the application's rules, when it has any, and returns the payload to write. */
  protected async validated(
    request: HttpRequest,
    scenario: string,
    target: Partial<Pick<ValidationInput, 'model' | 'relation' | 'parent' | 'id'>> = {},
  ): Promise<unknown> {
    const { validator } = this.service.runtime;
    if (!validator) {
      assertReadableBody(request);
      return request.body;
    }
    const context = this.context(request);
    const payload = await validator.validate({
      scenario,
      model: target.model ?? this.service.model,
      ...(target.relation === undefined ? {} : { relation: target.relation }),
      ...(target.parent === undefined ? {} : { parent: target.parent }),
      ...(target.id === undefined ? {} : { id: target.id }),
      payload: this.writable(request.body, scenario, target.relation, context),
      request: context,
    });
    assertReadableBody(request);
    return payload;
  }

  /** Fields the caller may not write leave the body before any rule sees them, as in Laravel. */
  private writable(body: unknown, scenario: string, relation: string | undefined, context: RequestContext): unknown {
    if (!/^(bulk_)?(create|update)$/.test(scenario)) return body;
    const service = relation === undefined ? this.service : this.relations.relatedService(relation);
    return service.authorized(body, context, relation !== undefined || scenario.startsWith('bulk_'));
  }

  private validatedRelation(
    request: HttpRequest,
    relation: string,
    parentId: ParentId,
    scenario: string,
    id?: unknown,
  ): Promise<unknown> {
    const parent = { model: this.service.model, id: parentId };
    return this.validated(request, scenario, { model: this.relations.relatedModel(relation), relation, parent, id });
  }

  /** The body decides whether it carries one record or many; it cannot choose the rules. */
  private creationScenario(endpoint: { scenario: string; bulkScenario: string }, body: unknown): string {
    return this.service.isBulk(body) ? endpoint.bulkScenario : endpoint.scenario;
  }

  private bulkIds(request: HttpRequest): unknown[] {
    assertReadableBody(request);
    return resolveBulkIds(request.body, entityKeys(this.service.model.modelKey));
  }

  private async file(table: ExportTable, format: 'xlsx' | 'pdf', filename: string): Promise<StreamableFile> {
    const { exporter } = this.service.runtime;
    const content = await (format === 'xlsx' ? exporter.xlsx(table) : exporter.pdf(table));
    return new StreamableFile(content, { type: EXPORTS[format], disposition: contentDisposition(filename) });
  }

  private allow(operation: RestOperation, request: HttpRequest): void {
    if (this.operations && !this.operations.has(operation)) throw this.missingRoute(request);
  }

  /** Laravel registers these routes only for soft-deletable models. */
  private allowSoftDelete(request: HttpRequest): void {
    this.allow('delete', request);
    if (this.service.model.softDeleteColumn === undefined) throw this.missingRoute(request);
  }

  private missingRoute(request: HttpRequest): Error {
    const path = (request.originalUrl ?? request.url).split('?', 1)[0] ?? '';
    return notFound(`The route ${path.replace(/^\//, '')} could not be found.`);
  }
}

export type UserRelationAction =
  | 'list'
  | 'show'
  | 'export-excel'
  | 'export-pdf'
  | 'create'
  | 'bulk-create'
  | 'update'
  | 'bulk-update'
  | 'delete'
  | 'bulk-delete';

type UserRelationHandler = (
  this: RestController,
  request: HttpRequest,
  relatedId: string,
) => Promise<unknown>;

/** Literal paths before the ones with a parameter, as in {@link RestController}. */
const USER_RELATION_ROUTES: readonly {
  action: UserRelationAction;
  route: (path: string) => MethodDecorator;
  path: string;
  endpoint: RestEndpointMetadata;
  run: (relation: string) => UserRelationHandler;
}[] = [
  {
    action: 'export-excel',
    route: Get,
    path: '/export/excel',
    endpoint: REST_ENDPOINTS.relationExportExcel,
    run: (relation) =>
      function (request) {
        return this.exportRelation(request, relation, null, 'xlsx');
      },
  },
  {
    action: 'export-pdf',
    route: Get,
    path: '/export/pdf',
    endpoint: REST_ENDPOINTS.relationExportPdf,
    run: (relation) =>
      function (request) {
        return this.exportRelation(request, relation, null, 'pdf');
      },
  },
  {
    action: 'list',
    route: Get,
    path: '',
    endpoint: REST_ENDPOINTS.relationList,
    run: (relation) =>
      function (request) {
        return this.listRelation(request, relation, null);
      },
  },
  {
    action: 'show',
    route: Get,
    path: '/:related_id',
    endpoint: REST_ENDPOINTS.relationShow,
    run: (relation) =>
      function (request, relatedId) {
        return this.showRelation(request, relation, null, relatedId);
      },
  },
  {
    action: 'create',
    route: Post,
    path: '',
    endpoint: REST_ENDPOINTS.relationCreate,
    run: (relation) =>
      function (request) {
        return this.createRelation(request, relation, null, false);
      },
  },
  {
    action: 'bulk-create',
    route: Post,
    path: '/bulk',
    endpoint: REST_ENDPOINTS.relationBulkCreate,
    run: (relation) =>
      function (request) {
        return this.createRelation(request, relation, null, true);
      },
  },
  {
    action: 'bulk-update',
    route: Put,
    path: '/bulk',
    endpoint: REST_ENDPOINTS.relationBulkUpdate,
    run: (relation) =>
      function (request) {
        return this.updateRelations(request, relation, null);
      },
  },
  {
    action: 'update',
    route: Put,
    path: '/:related_id',
    endpoint: REST_ENDPOINTS.relationUpdate,
    run: (relation) =>
      function (request, relatedId) {
        return this.updateRelation(request, relation, null, relatedId);
      },
  },
  {
    action: 'bulk-delete',
    route: Delete,
    path: '',
    endpoint: REST_ENDPOINTS.relationBulkDelete,
    run: (relation) =>
      function (request) {
        return this.deleteRelations(request, relation, null);
      },
  },
  {
    action: 'delete',
    route: Delete,
    path: '/:related_id',
    endpoint: REST_ENDPOINTS.relationDelete,
    run: (relation) =>
      function (request, relatedId) {
        return this.deleteRelation(request, relation, null, relatedId);
      },
  },
];

/**
 * Routes of a relation whose parent is the authenticated user: `GET /users/skills`
 * instead of `GET /users/1/skills`. The relation must also be configured in the
 * controller, and `userModel` set in the runtime.
 *
 * They must precede `:id`: do not redeclare parameterised routes in the class.
 */
export function UserRelationRoutes(
  relation: string,
  actions: readonly UserRelationAction[] = USER_RELATION_ROUTES.map(({ action }) => action),
): ClassDecorator {
  if (!/^[A-Za-z][A-Za-z0-9_-]*$/.test(relation)) throw badRequest(`'${relation}' is not a valid route segment.`);
  return (target) => {
    const prototype = target.prototype as object;
    for (const { action, route, path, endpoint, run } of USER_RELATION_ROUTES) {
      if (!actions.includes(action)) continue;
      const name = `${relation}:${action}`;
      const descriptor: PropertyDescriptor = {
        value: run(relation),
        writable: true,
        configurable: true,
        enumerable: false,
      };
      Object.defineProperty(prototype, name, descriptor);
      Req()(prototype, name, 0);
      Param('related_id')(prototype, name, 1);
      RestEndpoint({ ...endpoint, relation })(prototype, name, descriptor);
      route(`${relation}${path}`)(prototype, name, descriptor);
    }
  };
}
