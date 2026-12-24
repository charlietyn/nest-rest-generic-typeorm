import { AbilityRelationAuthorizer, RoleFieldWriteAuthorizer } from './authorization.js';
import type { AuthorizationContext, FieldWriteAuthorizer, FieldWriteMode, RelationAuthorizer } from './authorization.js';
import { MemoryCacheStore, ReadCache } from './cache.js';
import type { CacheStore } from './cache.js';
import { resolveCoreConfig } from './config.js';
import type { CoreConfig, CoreConfigInput } from './config.js';
import { CrossConnectionPlanner } from './cross-connection.js';
import { DefaultExportRenderer } from './export.js';
import type { ExportRenderer } from './export.js';
import { instrumentAdapter } from './instrumentation.js';
import type { ModelRef } from './metadata.js';
import { FilterParser } from './oper-parser.js';
import type { OrmAdapter, QueryInstrumentation, TransactionHandle } from './ports.js';
import { RelationLoader } from './relation-loader.js';
import { defaultRequestContext } from './request-context.js';
import type { RequestContextFactory } from './request-context.js';
import type { RequestValidator } from './request-validator.js';

export interface CoreRuntimeOptions {
  adapter: OrmAdapter;
  config?: CoreConfigInput;
  cacheStore?: CacheStore;
  /** Identity, tenant and channel of each request. */
  requestContext?: RequestContextFactory;
  authorization?: AuthorizationContext;
  relationAuthorizer?: RelationAuthorizer;
  fieldAuthorizer?: FieldWriteAuthorizer;
  /**
   * What to do with fields the caller may not write. By default a model that declares
   * `fieldsByRole` drops them (`silent`); only an explicit `off`, here or per `ResourceService`, does not.
   */
  fieldWriteMode?: FieldWriteMode;
  validator?: RequestValidator;
  exporter?: ExportRenderer;
  instrumentation?: QueryInstrumentation;
  /** Model of the authenticated user: parent of relation routes that carry no parent id. */
  userModel?: ModelRef;
  /** Failures that do not break the request: cache store, after-commit callbacks. */
  onBackgroundError?: (error: unknown) => void;
}

/** Collaborators shared by every resource of an application. Build one per adapter. */
export interface CoreRuntime {
  readonly adapter: OrmAdapter;
  readonly config: CoreConfig;
  readonly cache: ReadCache;
  readonly planner: CrossConnectionPlanner;
  readonly loader: RelationLoader;
  readonly filters: FilterParser;
  readonly relationAuthorizer: RelationAuthorizer;
  readonly fieldAuthorizer: FieldWriteAuthorizer;
  /** Unset: each model decides, by declaring `fieldsByRole` or not. */
  readonly fieldWriteMode: FieldWriteMode | undefined;
  readonly validator: RequestValidator | null;
  readonly exporter: ExportRenderer;
  readonly requestContext: RequestContextFactory;
  readonly userModel: ModelRef | null;
}

export function createCoreRuntime(options: CoreRuntimeOptions): CoreRuntime {
  const config = resolveCoreConfig(options.config);
  const adapter = options.instrumentation
    ? instrumentAdapter(options.adapter, options.instrumentation)
    : options.adapter;
  const planner = new CrossConnectionPlanner(adapter, config);
  return {
    adapter,
    config,
    cache: new ReadCache(options.cacheStore ?? new MemoryCacheStore(), config.cache, options.onBackgroundError),
    planner,
    loader: new RelationLoader(adapter, planner, config),
    filters: new FilterParser(config.filtering, adapter.connections),
    relationAuthorizer:
      options.relationAuthorizer ?? new AbilityRelationAuthorizer(config, options.authorization ?? null),
    fieldAuthorizer: options.fieldAuthorizer ?? new RoleFieldWriteAuthorizer(),
    fieldWriteMode: options.fieldWriteMode,
    validator: options.validator ?? null,
    exporter: options.exporter ?? new DefaultExportRenderer(),
    requestContext: options.requestContext ?? defaultRequestContext,
    userModel: options.userModel ?? null,
  };
}

/**
 * Runs `work` with one open transaction per connection. Each commits on its
 * own: with more than one, a failure while committing can leave the others
 * committed. There is no distributed transaction here.
 */
export async function runInTransactions<T>(
  adapter: Pick<OrmAdapter, 'transactions'>,
  connections: readonly string[],
  work: (tx: (connection: string) => TransactionHandle) => Promise<T>,
): Promise<T> {
  const open = new Map<string, TransactionHandle>();
  const pending = [...new Set(connections)];
  const next = async (): Promise<T> => {
    const connection = pending.shift();
    if (connection === undefined) {
      return work((name) => {
        const tx = open.get(name);
        if (!tx) throw new Error(`No transaction is open on connection '${name}'.`);
        return tx;
      });
    }
    return adapter.transactions.run(connection, (tx) => {
      open.set(connection, tx);
      return next();
    });
  };
  return next();
}
