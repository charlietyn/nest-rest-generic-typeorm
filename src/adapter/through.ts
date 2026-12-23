import type { ModelRef, Scalar } from '../core/index';

/** A many-to-many relation whose pivot table is an entity of its own, attributes included. */
export interface ThroughOptions {
  /** Entity of the pivot table. It decides the pivot's connection. */
  through: () => ModelRef;
  /** Pivot columns with the key of this model and of the related one. */
  parentKey: string;
  relatedKey: string;
  /** Pivot columns to return. Default: every one that is not a key, generated, managed or hidden. */
  columns?: readonly string[];
  /** Key of the pivot in JSON (Eloquent `->as()`). Default: `pivot`. */
  as?: string;
  /** Referenced columns. Default: both primary keys. */
  localKey?: string;
  foreignKey?: string;
  constraints?: Readonly<Record<string, Scalar>>;
}

export interface ThroughRelation extends ThroughOptions {
  readonly target: () => ModelRef;
}

const registry = new WeakMap<object, Record<string, ThroughRelation>>();

/**
 * Eloquent's `belongsToMany(...)->withPivot(...)`. TypeORM's own `@ManyToMany` also works, but its
 * pivot table cannot carry attributes.
 */
export function BelongsToMany(target: () => ModelRef, options: ThroughOptions): PropertyDecorator {
  return (prototype, property) => {
    const owner = prototype.constructor;
    registry.set(owner, { ...registry.get(owner), [String(property)]: { ...options, target } });
  };
}

export function throughRelations(ref: ModelRef): Readonly<Record<string, ThroughRelation>> {
  if (typeof ref !== 'function') return {};
  const parent: unknown = Object.getPrototypeOf(ref);
  return { ...(typeof parent === 'function' ? throughRelations(parent) : {}), ...registry.get(ref) };
}
