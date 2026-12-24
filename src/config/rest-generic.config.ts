import { DEFAULT_CORE_CONFIG, resolveCoreConfig } from '../core/index';
import type { CoreConfig, CoreConfigInput } from '../core/index';

export type RestGenericConfig = CoreConfig;
export type RestGenericConfigInput = CoreConfigInput;

/** Injection token of the resolved configuration. */
export const REST_GENERIC_CONFIG = 'REST_GENERIC_CONFIG';

export const DEFAULT_CONFIG: RestGenericConfig = DEFAULT_CORE_CONFIG;

/** Completes a partial configuration. `ttlByMethod` is merged key by key; lists are replaced. */
export function mergeConfig(input: RestGenericConfigInput = {}): RestGenericConfig {
  const ttlByMethod = { ...DEFAULT_CONFIG.cache.ttlByMethod, ...input.cache?.ttlByMethod };
  return structuredClone(resolveCoreConfig({ ...input, cache: { ...input.cache, ttlByMethod } }));
}
