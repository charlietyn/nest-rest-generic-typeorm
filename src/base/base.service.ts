import { AsyncLocalStorage } from 'node:async_hooks';
import type { ObjectLiteral, Repository } from 'typeorm';
import type { RgcCacheService } from '../cache/cache.service';
import { DEFAULT_CONFIG } from '../config/rest-generic.config';
import type { RestGenericConfig } from '../config/rest-generic.config';
import { exportColumns, rejectAggregates, ResourceService, SYSTEM_CONTEXT } from '../core/index';
import type { CoreRuntime, ExportTable, ReadParams, RequestContext, ResourceOptions, Row } from '../core/index';
import { runtimeFor } from '../module/runtime';

export interface ExportData {
  data: Row[];
  columns: string[];
}

/**
 * Service of one entity: every operation of the core's `ResourceService` on the
 * repository's data source. Extend it and pass what the module injects:
 *
 *   constructor(
 *     @InjectRepository(Product) repo: Repository<Product>,
 *     @Inject(REST_GENERIC_CONFIG) config: RestGenericConfig,
 *     cache: RgcCacheService,
 *   ) { super(repo, config, cache); }
 *
 * Without `GenericRestModule` a service works alone, on its own data source only.
 */
export abstract class BaseService<T extends ObjectLiteral = ObjectLiteral> extends ResourceService {
  /** Caller of the export under way: an override that forgets to pass it on must not read as the system. */
  private readonly exporting = new AsyncLocalStorage<RequestContext>();

  constructor(
    protected readonly repo: Repository<T>,
    settings: CoreRuntime | RestGenericConfig = DEFAULT_CONFIG,
    cache?: RgcCacheService,
    options: ResourceOptions = {},
  ) {
    super(runtimeFor(settings, repo.manager.connection, cache), repo.target as ResourceService['model']['ref'], options);
  }

  /** Rows and columns of a file. Override it to choose or format them. */
  async exportData(params: ReadParams, request?: RequestContext): Promise<ExportData> {
    const { data } = await this.list(params, request ?? this.exporting.getStore() ?? SYSTEM_CONTEXT);
    return { data: Array.isArray(data) ? (data as Row[]) : [], columns: exportColumns(this.model, params.columns, params.select) };
  }

  override async exportTable(
    params: ReadParams,
    request: RequestContext = SYSTEM_CONTEXT,
    context: 'exportExcel' | 'exportPdf' = 'exportExcel',
  ): Promise<ExportTable> {
    rejectAggregates({ ...params }, context);
    const { data, columns } = await this.exporting.run(request, () => this.exportData(params, request));
    return { title: 'Worksheet', columns, rows: data };
  }
}
