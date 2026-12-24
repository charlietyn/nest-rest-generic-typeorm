import { CoreConfigurationError } from './errors.js';

export type EagerRelationsPolicy = 'off' | 'require_read';
export type ToOnePolicy = 'allow' | 'require_read';

/** Same knobs and defaults as `config/rest-generic-class.php`, plus the bounds the core adds. */
export interface CoreConfig {
  filtering: {
    maxDepth: number;
    maxConditions: number;
    /** Levels of a path in `relations`: `reviews.user` is two. The relation of the route does not count. */
    maxRelationDepth: number;
    /**
     * Most rows one list or export may answer, paginated or not. More is a 400, never a cut list.
     * `null`, the default, sets no limit, as Laravel.
     */
    maxPageSize: number | null;
    /** `false` lets relations that exist but are not declared through (not recommended). */
    strictRelations: boolean;
    rejectInvalidJson: boolean;
  };
  aggregations: { maxMetrics: number };
  hierarchy: {
    /** Upper bound of nodes read to build one tree. */
    maxNodes: number;
  };
  cache: {
    enabled: boolean;
    prefix: string;
    ttl: number;
    ttlByMethod: Record<string, number>;
    cacheableMethods: string[];
    varyHeaders: string[];
  };
  authorization: {
    eagerRelations: EagerRelationsPolicy;
    eagerRelationsToOne: ToOnePolicy;
    relationAbilities: string[];
  };
  relations: {
    /** Keys sent per batch query when loading relations. */
    batchSize: number;
  };
  crossConnection: {
    /** Largest key set a filter may carry from one connection to another. */
    maxKeys: number;
  };
  errors: {
    /** `host`: `{error:{id,message,timestamp}}` (generated Laravel app). `laravel`: `{message}`. */
    envelope: 'host' | 'laravel';
    /** Adds structured, SQL-free details to database errors. */
    debug: boolean;
  };
}

export type CoreConfigInput = { [K in keyof CoreConfig]?: Partial<CoreConfig[K]> };

export const DEFAULT_CORE_CONFIG: CoreConfig = {
  filtering: {
    maxDepth: 5,
    maxConditions: 100,
    maxRelationDepth: 5,
    maxPageSize: null,
    strictRelations: true,
    rejectInvalidJson: true,
  },
  aggregations: { maxMetrics: 10 },
  hierarchy: { maxNodes: 10_000 },
  cache: {
    enabled: false,
    prefix: 'rgc:v2',
    ttl: 60,
    ttlByMethod: { list_all: 60, get_one: 30 },
    cacheableMethods: ['list_all', 'get_one'],
    varyHeaders: ['Accept-Language', 'X-Tenant-Id'],
  },
  authorization: { eagerRelations: 'off', eagerRelationsToOne: 'allow', relationAbilities: ['read', 'manage'] },
  relations: { batchSize: 500 },
  crossConnection: { maxKeys: 5_000 },
  errors: { envelope: 'host', debug: false },
};

export function resolveCoreConfig(input: CoreConfigInput = {}): CoreConfig {
  const base = DEFAULT_CORE_CONFIG;
  const filtering = { ...base.filtering, ...input.filtering };
  const { maxPageSize, maxRelationDepth } = filtering;
  // A limit that is not a number would never be reached.
  if (!Number.isSafeInteger(maxRelationDepth) || maxRelationDepth < 0) {
    throw new CoreConfigurationError('filtering.maxRelationDepth must be an integer of 0 or more.');
  }
  if (maxPageSize !== null && (!Number.isSafeInteger(maxPageSize) || maxPageSize < 1)) {
    throw new CoreConfigurationError('filtering.maxPageSize must be a positive integer or null.');
  }
  return {
    filtering,
    aggregations: { ...base.aggregations, ...input.aggregations },
    hierarchy: { ...base.hierarchy, ...input.hierarchy },
    cache: { ...base.cache, ...input.cache },
    authorization: { ...base.authorization, ...input.authorization },
    relations: { ...base.relations, ...input.relations },
    crossConnection: { ...base.crossConnection, ...input.crossConnection },
    errors: { ...base.errors, ...input.errors },
  };
}
