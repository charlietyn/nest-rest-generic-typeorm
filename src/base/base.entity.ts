import type { AggregatePermissions, ModelRef } from '../core/index';

/**
 * Conventions of an entity as static members, the counterpart of the PHP
 * `BaseModel` constants. `@RestModel` offers the same options and wins over them.
 */
export abstract class BaseEntity {
  /** Logical name: key of the records in bulk payloads. Default: the class name. */
  static readonly MODEL: string = '';

  /** Relations clients may load, filter and order by. None by default. */
  static readonly RELATIONS: readonly string[] = [];

  /** Column with the parent of a tree. `null` rejects the `hierarchy` parameter. */
  static readonly HIERARCHY_FIELD_ID: string | null = null;

  /** Other models whose cached reads a write to this one makes stale. */
  static readonly CACHE_INVALIDATES: readonly ModelRef[] = [];

  /** Column that identifies the record in updates instead of the primary key. */
  static readonly FIELD_KEY_UPDATE: string | null = null;

  /** `{ role: [field, ...] }`: fields only that role may write. See `fieldWriteMode` for what happens to the rest. */
  static readonly FIELDS_BY_ROLE: Readonly<Record<string, readonly string[]>> = {};

  /** Columns never returned nor accepted in filters. `select: false` hides a column too. */
  static readonly HIDDEN: readonly string[] = [];

  /** Aggregate functions allowed per column. Without it, only what the core allows by default. */
  static readonly AGGREGATES: AggregatePermissions | undefined = undefined;
}
