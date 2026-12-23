import type { AggregatePermissions, ModelOptions, ModelRef } from '../core/index';

/** The static members {@link BaseEntity} documents, as contract options. `@RestModel` wins over them. */
export function staticOptions(ref: ModelRef): ModelOptions {
  if (typeof ref !== 'function') return {};
  const read = <T>(name: string): T | undefined => (ref as unknown as Record<string, T | null | undefined>)[name] ?? undefined;
  const model = read<string>('MODEL');
  const relations = read<readonly string[]>('RELATIONS');
  const hierarchy = read<string>('HIERARCHY_FIELD_ID');
  const cacheInvalidates = read<readonly ModelRef[]>('CACHE_INVALIDATES');
  const fieldKeyUpdate = read<string>('FIELD_KEY_UPDATE');
  const fieldsByRole = read<Record<string, readonly string[]>>('FIELDS_BY_ROLE');
  const hidden = read<readonly string[]>('HIDDEN');
  const aggregates = read<AggregatePermissions>('AGGREGATES');
  return {
    ...(model ? { model } : {}),
    ...(relations ? { relations } : {}),
    ...(hierarchy ? { hierarchy } : {}),
    ...(cacheInvalidates ? { cacheInvalidates } : {}),
    ...(fieldKeyUpdate ? { fieldKeyUpdate } : {}),
    ...(fieldsByRole ? { fieldsByRole } : {}),
    ...(hidden ? { hidden } : {}),
    ...(aggregates ? { aggregates } : {}),
  };
}
