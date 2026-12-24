import type { DataSource } from 'typeorm';
import { TypeOrmAdapter } from '../adapter/typeorm-adapter';
import { TypeOrmConnections } from '../adapter/connections';
import type { RestGenericConfig } from '../config/rest-generic.config';
import { createCoreRuntime } from '../core/index';
import type { CacheStore, CoreRuntime, CoreRuntimeOptions } from '../core/index';

/** What an application configures. The adapter is this library's. */
export type RuntimeOptions = Omit<CoreRuntimeOptions, 'adapter' | 'config'>;

/** Runtimes by the configuration object a container injects: services receive that object. */
const shared = new WeakMap<RestGenericConfig, CoreRuntime>();
/** Runtimes of services built by hand, without the module. */
const standalone = new WeakMap<DataSource, WeakMap<RestGenericConfig, CoreRuntime>>();

export function createRuntime(config: RestGenericConfig, options: RuntimeOptions = {}): CoreRuntime {
  const { onBackgroundError } = options;
  const adapter = new TypeOrmAdapter([], onBackgroundError ? { onBackgroundError } : {});
  return createCoreRuntime({ ...options, config, adapter });
}

export function shareRuntime(config: RestGenericConfig, runtime: CoreRuntime): void {
  shared.set(config, runtime);
}

export function sharedRuntime(config: RestGenericConfig): CoreRuntime | undefined {
  return shared.get(config);
}

/** The runtime of a service, which from then on knows the service's data source. */
export function runtimeFor(
  settings: CoreRuntime | RestGenericConfig,
  dataSource: DataSource,
  cacheStore?: CacheStore,
): CoreRuntime {
  const runtime = 'adapter' in settings ? settings : (shared.get(settings) ?? standaloneRuntime(settings, dataSource, cacheStore));
  registerDataSource(runtime, dataSource);
  return runtime;
}

export function registerDataSource(runtime: CoreRuntime, dataSource: DataSource): void {
  const { connections } = runtime.adapter;
  if (connections instanceof TypeOrmConnections) connections.register(dataSource);
}

function standaloneRuntime(config: RestGenericConfig, dataSource: DataSource, cacheStore?: CacheStore): CoreRuntime {
  const known = standalone.get(dataSource) ?? new WeakMap<RestGenericConfig, CoreRuntime>();
  standalone.set(dataSource, known);
  const runtime = known.get(config) ?? createRuntime(config, cacheStore ? { cacheStore } : {});
  known.set(config, runtime);
  return runtime;
}
