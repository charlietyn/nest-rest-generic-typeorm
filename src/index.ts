/** @charlietyn/nest-rest-typeorm: the REST contract of `rest-generic-class` for NestJS and TypeORM. */

// Base classes
export { BaseEntity } from './base/base.entity';
export { BaseService } from './base/base.service';
export type { ExportData } from './base/base.service';
export { RestController } from './base/rest.controller';

// Module and configuration
export { GenericRestModule, RGC_CACHE_STORE, RGC_RUNTIME } from './module/generic-rest.module';
export type { GenericRestModuleAsyncOptions, GenericRestModuleOptions } from './module/generic-rest.module';
export { DEFAULT_CONFIG, mergeConfig, REST_GENERIC_CONFIG } from './config/rest-generic.config';
export type { RestGenericConfig, RestGenericConfigInput } from './config/rest-generic.config';

// Cache
export { RgcCacheService } from './cache/cache.service';
export type { RgcCacheStore } from './cache/cache.service';
export { CacheManagerCacheStore as CacheManagerStore, MemoryCacheStore as InMemoryCacheStore } from './core/index';

// HTTP helpers
export { injectParams } from './http/inject-params';
export { Roles, ROLES_KEY, RolesGuard } from './security/roles.guard';
export type { ReadParams as FilterParams } from './core/index';

// TypeORM adapter
export { BelongsToMany, connectionName, TypeOrmAdapter, TypeOrmConnections } from './adapter/index';
export type { ThroughOptions, TypeOrmAdapterOptions } from './adapter/index';

// The shared REST core: contract, ports and services. The names above win over its own.
export * from './core/index';
