import { CoreConfigurationError } from './errors.js';
import type {
  AggregatePermissions,
  ColumnDefinition,
  ModelDefinition,
  ModelRef,
  PivotDefinition,
  RelationDefinition,
  RelationKind,
} from './metadata.js';
import { snake } from './values.js';
import type { Scalar } from './values.js';

/** A relation declared by hand: the only way to relate models of different connections. */
export interface RelationOptions {
  kind: RelationKind;
  target: () => ModelRef;
  localKey: string;
  foreignKey: string;
  outputKey?: string;
  constraints?: Readonly<Record<string, Scalar>>;
  pivot?: Omit<PivotDefinition, 'columns' | 'outputKey'> & { columns?: readonly string[]; outputKey?: string };
}

/** Contract declarations of a model (the constants an Eloquent model carries). */
export interface ModelOptions {
  model?: string;
  qualifiedName?: string;
  connection?: string;
  /** Relations a client may load, filter, order and aggregate by. */
  relations?: readonly string[];
  hidden?: readonly string[];
  fillable?: readonly string[];
  defaults?: Readonly<Record<string, unknown>>;
  hierarchy?: string;
  /** `false` disables soft delete even when the ORM reports a deletion column. */
  softDelete?: string | false;
  fieldKeyUpdate?: string;
  fieldsByRole?: Readonly<Record<string, readonly string[]>>;
  aggregates?: AggregatePermissions;
  cacheInvalidates?: readonly ModelRef[];
  perPage?: number;
  crossConnectionRelations?: Readonly<Record<string, RelationOptions>>;
}

const registry = new WeakMap<object, ModelOptions>();
const named = new Map<string, ModelOptions>();

function merge(current: ModelOptions | undefined, next: ModelOptions): ModelOptions {
  return {
    ...current,
    ...next,
    hidden: [...new Set([...(current?.hidden ?? []), ...(next.hidden ?? [])])],
    crossConnectionRelations: { ...current?.crossConnectionRelations, ...next.crossConnectionRelations },
  };
}

/** Attaches contract options to a class, a schema object or a registered model name. */
export function registerModelOptions(ref: ModelRef, options: ModelOptions): void {
  if (typeof ref === 'string') named.set(ref, merge(named.get(ref), options));
  else registry.set(ref, merge(registry.get(ref), options));
}

export function getModelOptions(ref: ModelRef): ModelOptions {
  if (typeof ref === 'string') return named.get(ref) ?? {};
  const own = registry.get(ref);
  const parent: unknown = typeof ref === 'function' ? Object.getPrototypeOf(ref) : undefined;
  const inherited = typeof parent === 'function' && parent !== Function.prototype ? getModelOptions(parent) : undefined;
  if (!inherited) return own ?? {};
  return own ? merge(inherited, own) : inherited;
}

/** Declares the contract of a model: `@RestModel({ relations: ['user'], hierarchy: 'father_id' })`. */
export function RestModel(options: ModelOptions = {}): ClassDecorator {
  return (target) => registerModelOptions(target, options);
}

/** Marks a property as hidden: never serialised, filtered, sorted or selected. */
export function RestHidden(): PropertyDecorator {
  return (target, property) => registerModelOptions(target.constructor, { hidden: [String(property)] });
}

/** Declares a relation the ORM cannot map because the other model lives on another connection. */
export function CrossConnectionRelation(options: RelationOptions): PropertyDecorator {
  return (target, property) =>
    registerModelOptions(target.constructor, { crossConnectionRelations: { [String(property)]: options } });
}

/** What an adapter reads from its ORM. Everything else comes from {@link ModelOptions}. */
export interface ModelSource {
  ref: ModelRef;
  name: string;
  table: string;
  schema?: string;
  connection: string;
  /** Columns of the primary key, in order. */
  primaryKey: readonly string[];
  columns: readonly ColumnDefinition[];
  relations: Readonly<Record<string, Omit<RelationOptions, 'target'> & { target: () => ModelRef }>>;
  softDeleteColumn?: string;
  timestamps?: readonly string[];
  /** Columns the ORM itself excludes from output (`select: false`, `hidden: true`). */
  hidden?: readonly string[];
}

/** Merges ORM metadata with contract options into the definition the core works with. */
export function defineModel(
  source: ModelSource,
  resolve: (ref: ModelRef) => ModelDefinition,
  options: ModelOptions = getModelOptions(source.ref),
): ModelDefinition {
  const connection = options.connection ?? source.connection;
  const softDeleteColumn = options.softDelete === false ? undefined : (options.softDelete ?? source.softDeleteColumn);
  const timestamps = source.timestamps ?? [];
  const managed = new Set([...timestamps, softDeleteColumn]);
  const [primaryKey] = source.primaryKey;
  if (primaryKey === undefined) throw new CoreConfigurationError(`Model ${source.name} has no primary key.`);
  const relations: Record<string, RelationDefinition> = {};
  for (const [name, relation] of Object.entries({ ...source.relations, ...options.crossConnectionRelations })) {
    relations[name] = defineRelation(name, relation, resolve);
  }
  const definition: ModelDefinition = {
    ref: source.ref,
    name: source.name,
    ...(options.qualifiedName === undefined ? {} : { qualifiedName: options.qualifiedName }),
    modelKey: options.model ?? source.name,
    table: source.table,
    ...(source.schema === undefined ? {} : { schema: source.schema }),
    connection,
    primaryKey,
    keyColumns: source.primaryKey,
    columns: source.columns,
    fillable:
      options.fillable ??
      source.columns.filter((column) => !column.generated && !managed.has(column.name)).map((column) => column.name),
    defaults: options.defaults ?? {},
    hidden: [...new Set([...(source.hidden ?? []), ...(options.hidden ?? [])])],
    relations,
    ...(options.relations === undefined ? {} : { allowedRelations: options.relations }),
    ...(options.hierarchy === undefined ? {} : { hierarchyField: options.hierarchy }),
    ...(softDeleteColumn === undefined ? {} : { softDeleteColumn }),
    timestamps,
    ...(options.fieldKeyUpdate === undefined ? {} : { fieldKeyUpdate: options.fieldKeyUpdate }),
    fieldsByRole: options.fieldsByRole ?? {},
    aggregates: options.aggregates ?? {},
    cacheInvalidates: options.cacheInvalidates ?? [],
    perPage: options.perPage ?? 15,
  };
  assertColumns(definition);
  return definition;
}

function defineRelation(
  name: string,
  options: RelationOptions,
  resolve: (ref: ModelRef) => ModelDefinition,
): RelationDefinition {
  if ((options.kind === 'belongsToMany') !== (options.pivot !== undefined)) {
    throw new CoreConfigurationError(`Relation '${name}': a pivot is required by, and only by, belongsToMany.`);
  }
  return {
    name,
    outputKey: options.outputKey ?? snake(name),
    kind: options.kind,
    localKey: options.localKey,
    foreignKey: options.foreignKey,
    target: () => resolve(options.target()),
    ...(options.constraints === undefined ? {} : { constraints: options.constraints }),
    ...(options.pivot === undefined
      ? {}
      : {
          pivot: {
            ...options.pivot,
            outputKey: options.pivot.outputKey ?? 'pivot',
            columns: options.pivot.columns ?? [],
          } satisfies PivotDefinition,
        }),
  };
}

function assertColumns(model: ModelDefinition): void {
  const names = new Set(model.columns.map((column) => column.name));
  const required: Record<string, string | undefined> = {
    primaryKey: model.primaryKey,
    hierarchy: model.hierarchyField,
    softDelete: model.softDeleteColumn,
    fieldKeyUpdate: model.fieldKeyUpdate,
  };
  for (const [option, column] of Object.entries(required)) {
    if (column !== undefined && !names.has(column)) {
      throw new CoreConfigurationError(`Model ${model.name}: ${option} names '${column}', which is not a column.`);
    }
  }
}
