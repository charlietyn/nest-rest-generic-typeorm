import type { Scalar } from './values.js';

/** Whatever the ORM uses to name a model: an entity class, a schema object or a registered name. */
export type ModelRef = object | string;

export type ColumnType =
  | 'string'
  | 'integer'
  | 'decimal'
  | 'boolean'
  | 'date'
  | 'datetime'
  | 'json'
  | 'uuid'
  | 'binary'
  | 'unknown';

export interface ColumnDefinition {
  /** Contract name: what clients send and receive. Adapters map it to their property or field. */
  readonly name: string;
  readonly type: ColumnType;
  readonly nullable?: boolean;
  /** Filled by the database or the ORM; not mass-assignable unless `fillable` lists it. */
  readonly generated?: boolean;
  /** Overrides the default JSON representation of the stored value. */
  readonly serialize?: (value: unknown) => unknown;
}

export type RelationKind = 'belongsTo' | 'hasOne' | 'hasMany' | 'belongsToMany';

export interface PivotDefinition {
  /** Name of the pivot table or collection, as the adapter addresses it. */
  readonly table: string;
  readonly schema?: string;
  readonly connection: string;
  /** ORM model of the pivot, when it has one. */
  readonly ref?: ModelRef;
  /** Pivot column holding the parent's `localKey`. */
  readonly parentKey: string;
  /** Pivot column holding the related model's `foreignKey`. */
  readonly relatedKey: string;
  /** Key of the pivot in JSON output (Eloquent `->as()`); `pivot` by default. */
  readonly outputKey: string;
  /** Extra pivot columns exposed under `outputKey` (Eloquent `withPivot`). */
  readonly columns: readonly string[];
  /** Fixed values that scope the pivot (morphToMany type column). */
  readonly constraints?: Readonly<Record<string, Scalar>>;
}

/**
 * A relation, always read the same way: rows of `target` whose `foreignKey`
 * equals the declaring model's `localKey`, through `pivot` for many-to-many.
 * For `belongsTo`, `localKey` is the foreign key column of the declaring model
 * and `foreignKey` is the owner's key.
 */
export interface RelationDefinition {
  readonly name: string;
  /** Key in JSON output. Eloquent snake-cases relation names. */
  readonly outputKey: string;
  readonly kind: RelationKind;
  readonly localKey: string;
  readonly foreignKey: string;
  readonly target: () => ModelDefinition;
  readonly pivot?: PivotDefinition;
  /** Fixed values that scope the related rows (morphOne/morphMany type column). */
  readonly constraints?: Readonly<Record<string, Scalar>>;
}

export type AggregateFunction = 'count' | 'sum' | 'avg' | 'min' | 'max';
/** Column (or `*`) → functions a client may request on it. */
export type AggregatePermissions = Readonly<Record<string, readonly AggregateFunction[]>>;

export interface ModelDefinition {
  readonly ref: ModelRef;
  /** Class name, used in messages. */
  readonly name: string;
  /** Longer name for the errors where Laravel quotes the class path. Default: `name`. */
  readonly qualifiedName?: string;
  /** Eloquent `MODEL`: the entity key of bulk bodies. */
  readonly modelKey: string;
  readonly table: string;
  readonly schema?: string;
  readonly connection: string;
  /** Column a record is addressed by. The first one when the key is composite. */
  readonly primaryKey: string;
  /** Every column of the primary key: what identifies exactly one row. */
  readonly keyColumns: readonly string[];
  readonly columns: readonly ColumnDefinition[];
  readonly fillable: readonly string[];
  /** Values a new record starts with, and shows in the create answer (Eloquent `$attributes`). */
  readonly defaults: Readonly<Record<string, unknown>>;
  readonly hidden: readonly string[];
  /** Every relation the model has. */
  readonly relations: Readonly<Record<string, RelationDefinition>>;
  /** Eloquent `RELATIONS`: names a client may use. `undefined` = not declared. */
  readonly allowedRelations?: readonly string[];
  readonly hierarchyField?: string;
  readonly softDeleteColumn?: string;
  readonly timestamps: readonly string[];
  /** Column that identifies the record on update instead of the primary key. */
  readonly fieldKeyUpdate?: string;
  /** Role → columns only that role may write. */
  readonly fieldsByRole: Readonly<Record<string, readonly string[]>>;
  readonly aggregates: AggregatePermissions;
  /** Models whose cached lists depend on this one. */
  readonly cacheInvalidates: readonly ModelRef[];
  readonly perPage: number;
}

export function isToOne(relation: RelationDefinition): boolean {
  return relation.kind === 'belongsTo' || relation.kind === 'hasOne';
}

/** Name used where Laravel quotes the class path. */
export function qualifiedName(model: Pick<ModelDefinition, 'name' | 'qualifiedName'>): string {
  return model.qualifiedName ?? model.name;
}

/** `schema.table` when the model has a schema. */
export function qualifiedTable(model: ModelDefinition): string {
  return model.schema ? `${model.schema}.${model.table}` : model.table;
}

export function findColumn(model: ModelDefinition, name: string): ColumnDefinition | undefined {
  const exact = model.columns.find((column) => column.name === name);
  if (exact) return exact;
  const lower = name.toLowerCase();
  return model.columns.find((column) => column.name.toLowerCase() === lower);
}

/** Whether loading or filtering the relation leaves the model's connection. */
export function crossesConnection(model: ModelDefinition, relation: RelationDefinition): boolean {
  return (
    relation.target().connection !== model.connection ||
    (relation.pivot !== undefined && relation.pivot.connection !== model.connection)
  );
}
