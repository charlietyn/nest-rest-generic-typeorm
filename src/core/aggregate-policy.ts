import { aggregateRequest } from './aggregate-spec.js';
import type { AggregateSpec } from './aggregate-spec.js';
import { assertVisible } from './column-guard.js';
import type { CoreConfig } from './config.js';
import { badRequest } from './errors.js';
import { crossesConnection } from './metadata.js';
import type { AggregateFunction, ColumnType, ModelDefinition, RelationDefinition } from './metadata.js';
import { allowedRelations } from './relation-paths.js';
import { jsonValue } from './serializer.js';
import { isList, isRecord, text } from './values.js';

/** Checks a normalised aggregation request against what the models authorise. */
export function assertAggregatesAllowed(
  model: ModelDefinition,
  params: Readonly<Record<string, unknown>>,
  config: CoreConfig['filtering'],
): void {
  const { aggregate, withAggregates } = aggregateRequest(params);
  aggregate?.forEach((spec, index) => assertSpec(model, model, spec, `aggregate.${index}`, params['select']));
  withAggregates?.forEach((spec, index) => {
    const path = `with_aggregates.${index}`;
    const target = aggregateRelation(model, spec.relation, path, config).target();
    assertSpec(model, target, spec, path, params['select']);
  });
  assertOrder(model, params['orderby'], (withAggregates ?? []).map((spec) => spec.as));
}

export function aggregateRelation(
  model: ModelDefinition,
  name: string,
  path: string,
  config: CoreConfig['filtering'],
): RelationDefinition {
  const relation = allowedRelations(model, config).includes(name) ? model.relations[name] : undefined;
  if (!relation) throw badRequest(`${path}.relation: relation is not authorized.`);
  if (crossesConnection(model, relation)) {
    throw badRequest(`${path}.relation: cross-connection aggregates are not supported.`);
  }
  return relation;
}

function assertSpec(
  model: ModelDefinition,
  target: ModelDefinition,
  spec: AggregateSpec,
  path: string,
  select: unknown,
): void {
  const permitted = Object.prototype.hasOwnProperty.call(target.aggregates, spec.column)
    ? target.aggregates[spec.column]
    : undefined;
  if (!permitted?.includes(spec.function)) {
    throw badRequest(`${path}.column: aggregate is not authorized on this model.`);
  }
  if (spec.column !== '*' && !target.columns.some((column) => column.name === spec.column)) {
    throw badRequest(`${path}.column: column does not exist.`);
  }
  if (spec.column !== '*') assertVisible(target, spec.column, 'aggregate');
  const alias = spec.as.toLowerCase();
  const reserved = [
    ...model.columns.map((column) => column.name),
    ...Object.values(model.relations).flatMap((relation) => [relation.name, relation.outputKey]),
  ];
  if (reserved.some((name) => name.toLowerCase() === alias)) {
    throw badRequest(`${path}.as: alias conflicts with a model attribute or relation.`);
  }
  for (const selected of isList(select) ? select : []) {
    const match = typeof selected === 'string' ? /\s+as\s+([a-zA-Z_][a-zA-Z0-9_]*)$/i.exec(selected) : null;
    if (match?.[1]?.toLowerCase() === alias) throw badRequest(`${path}.as: alias conflicts with select.`);
  }
}

function assertOrder(model: ModelDefinition, orderby: unknown, aliases: readonly string[]): void {
  for (const entry of isRecord(orderby) || isList(orderby) ? Object.values(orderby) : []) {
    if (!isRecord(entry)) throw badRequest('orderby: expected objects with column/direction pairs.');
    for (const [column, direction] of Object.entries(entry)) {
      if (typeof direction !== 'string' || !['asc', 'desc'].includes(direction.toLowerCase())) {
        throw badRequest('orderby: direction must be asc or desc.');
      }
      const known = aliases.includes(column) || model.columns.some((candidate) => candidate.name === column);
      if (!column.includes('.') && !known) throw badRequest('orderby: unknown column or aggregate alias.');
    }
  }
}

/** Public type of a metric whatever the driver returns: integer count, textual sum and average. */
export function metricValue(name: AggregateFunction, value: unknown, type: ColumnType = 'unknown'): unknown {
  switch (name) {
    case 'count':
      return Number(value ?? 0);
    case 'sum':
      return text(value ?? 0);
    case 'avg':
      return value === null || value === undefined ? null : text(value);
    default:
      // Aggregates are not cast: Laravel answers dates as the database writes them.
      if (value instanceof Date) return value.toISOString().slice(0, type === 'date' ? 10 : 19).replace('T', ' ');
      return typeof value === 'bigint' ? jsonValue(value, type) : (value ?? null);
  }
}
