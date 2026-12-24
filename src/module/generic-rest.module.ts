import { Global, Logger, Module } from '@nestjs/common';
import type { DynamicModule, ModuleMetadata, OnModuleInit, Provider } from '@nestjs/common';
import { ModuleRef, ModulesContainer } from '@nestjs/core';
import { DataSource } from 'typeorm';
import { isSupported } from '../adapter/connections';
import { RgcCacheService } from '../cache/cache.service';
import type { RgcCacheStore } from '../cache/cache.service';
import { mergeConfig, REST_GENERIC_CONFIG } from '../config/rest-generic.config';
import type { RestGenericConfig, RestGenericConfigInput } from '../config/rest-generic.config';
import { MemoryCacheStore } from '../core/index';
import type { CoreRuntime } from '../core/index';
import { createRuntime, registerDataSource, sharedRuntime, shareRuntime } from './runtime';
import type { RuntimeOptions } from './runtime';

/** Injection tokens: the application's cache store and the core runtime every service shares. */
export const RGC_CACHE_STORE = 'RGC_CACHE_STORE';
export const RGC_RUNTIME = 'RGC_RUNTIME';
const OPTIONS = 'RGC_MODULE_OPTIONS';

/** Configuration plus the application's collaborators: validator, identity, authorization, instrumentation... */
export interface GenericRestModuleOptions extends Omit<RuntimeOptions, 'cacheStore'> {
  config?: RestGenericConfigInput;
  /** Shared cache store. Default: in memory, valid for one process. */
  cacheStore?: RgcCacheStore;
}

export interface GenericRestModuleAsyncOptions extends Pick<ModuleMetadata, 'imports'> {
  inject?: NonNullable<Extract<Provider, { useFactory: unknown }>['inject']>;
  // Nest passes whatever `inject` names: only the application knows their types.
  useFactory: (...dependencies: any[]) => GenericRestModuleOptions | Promise<GenericRestModuleOptions>;
}

/**
 * One configuration, cache and runtime for the application's services. It also
 * finds every TypeORM data source of the application, so that models on
 * different connections can relate to each other.
 *
 *   GenericRestModule.forRoot({ config: { cache: { enabled: true } } })
 */
@Global()
@Module({})
export class GenericRestModule implements OnModuleInit {
  constructor(
    private readonly modules: ModulesContainer,
    private readonly own: ModuleRef,
  ) {}

  static forRoot(options: GenericRestModuleOptions = {}): DynamicModule {
    return definition({ provide: OPTIONS, useValue: options });
  }

  static forRootAsync({ imports = [], inject = [], useFactory }: GenericRestModuleAsyncOptions): DynamicModule {
    return definition({ provide: OPTIONS, inject, useFactory }, imports);
  }

  onModuleInit(): void {
    const runtime = this.own.get<CoreRuntime>(RGC_RUNTIME);
    for (const module of this.modules.values()) {
      for (const provider of module.providers.values()) {
        const instance: unknown = provider.isDependencyTreeStatic() ? provider.instance : undefined;
        if (instance instanceof DataSource && isSupported(instance)) registerDataSource(runtime, instance);
      }
    }
  }
}

function definition(options: Provider, imports: NonNullable<ModuleMetadata['imports']> = []): DynamicModule {
  return {
    module: GenericRestModule,
    imports,
    providers: [
      options,
      {
        provide: RGC_CACHE_STORE,
        inject: [OPTIONS],
        useFactory: ({ cacheStore }: GenericRestModuleOptions) => cacheStore ?? new MemoryCacheStore(),
      },
      { provide: RgcCacheService, inject: [RGC_CACHE_STORE], useFactory: (store: RgcCacheStore) => new RgcCacheService(store) },
      { provide: REST_GENERIC_CONFIG, inject: [OPTIONS, RgcCacheService], useFactory: configure },
      { provide: RGC_RUNTIME, inject: [REST_GENERIC_CONFIG], useFactory: (config: RestGenericConfig) => sharedRuntime(config) },
    ],
    exports: [REST_GENERIC_CONFIG, RGC_CACHE_STORE, RGC_RUNTIME, RgcCacheService],
  };
}

/** The configuration of this container. Its runtime exists before any service can receive it. */
function configure({ config: input, ...options }: GenericRestModuleOptions, cacheStore: RgcCacheService): RestGenericConfig {
  const logger = new Logger(GenericRestModule.name);
  const onBackgroundError = (error: unknown): void => logger.error(error instanceof Error ? error.message : String(error));
  const config = mergeConfig(input);
  shareRuntime(config, createRuntime(config, { onBackgroundError, ...options, cacheStore }));
  return config;
}
