import type { CoreConfig } from './config.js';
import { badRequest, CoreHttpException } from './errors.js';
import { qualifiedName } from './metadata.js';
import type { ModelDefinition, RelationDefinition } from './metadata.js';
import { decodeJson } from './json-parameter.js';
import { isList, isRecord } from './values.js';

type Filtering = Pick<CoreConfig['filtering'], 'strictRelations'>;
type Loading = Pick<CoreConfig['filtering'], 'strictRelations' | 'maxRelationDepth'>;

/** One requested relation: `user.roles:id,name`. */
export interface RelationRequest {
  readonly path: string;
  readonly segments: readonly string[];
  readonly fields: readonly string[] | null;
}

/** Names a client may use on the model. */
export function allowedRelations(model: ModelDefinition, config: Filtering): readonly string[] {
  if (model.allowedRelations) return model.allowedRelations;
  return config.strictRelations ? [] : Object.keys(model.relations);
}

/** Existing relation whose name was already whitelisted. */
export function relationOf(model: ModelDefinition, name: string): RelationDefinition {
  const relation = Object.prototype.hasOwnProperty.call(model.relations, name) ? model.relations[name] : undefined;
  if (!relation) throw badRequest(`Relation '${name}' does not exist on model ${qualifiedName(model)}.`);
  return relation;
}

export function assertDeclaresRelations(model: ModelDefinition, config: Filtering): void {
  if (model.allowedRelations || !config.strictRelations) return;
  throw new CoreHttpException(
    500,
    `Model ${qualifiedName(model)} must define const RELATIONS for security. ` +
      "Set 'filtering.strict_relations' => false to auto-detect (not recommended).",
  );
}

/**
 * Walks a path checking every segment against the whitelist of its own model.
 * RGC checks only the first one, which exposes relations no model declared.
 */
export function resolvePath(
  model: ModelDefinition,
  segments: readonly string[],
  config: Filtering,
  denied: (name: string, model: ModelDefinition, allowed: readonly string[]) => string,
): RelationDefinition[] {
  let current = model;
  return segments.map((name, index) => {
    if (index > 0) relationOf(current, name);
    assertDeclaresRelations(current, config);
    const allowed = allowedRelations(current, config);
    if (!allowed.includes(name)) throw badRequest(denied(name, current, allowed));
    const relation = relationOf(current, name);
    current = relation.target();
    return relation;
  });
}

export const deniedForLoading = (name: string, _model: ModelDefinition, allowed: readonly string[]): string =>
  `Relation '${name}' is not allowed. Allowed: ${allowed.join(', ')}`;

export const deniedForFiltering = (name: string, model: ModelDefinition, allowed: readonly string[]): string =>
  `Relation '${name}' is not allowed for filtering on model ${qualifiedName(model)}. Allowed relations: ${allowed.join(', ')}`;

export const deniedForOrdering = (name: string, model: ModelDefinition, allowed: readonly string[]): string =>
  `Relation '${name}' is not allowed for ordering on ${model.name}. Allowed: ${allowed.length ? allowed.join(', ') : '(none)'}`;

export function parseRelation(value: string): RelationRequest {
  const colon = value.indexOf(':');
  const path = (colon < 0 ? value : value.slice(0, colon)).trim();
  const fields =
    colon < 0
      ? null
      : value
          .slice(colon + 1)
          .split(',')
          .map((field) => field.trim())
          .filter((field) => field !== '');
  return { path, segments: path.split('.'), fields: fields?.length ? fields : null };
}

/**
 * `relations`: a list, its JSON, a single name, or a list holding `all`. Only a path goes deeper:
 * lists and objects inside the list are ignored.
 */
export function parseRelations(value: unknown, model: ModelDefinition, config: Loading): RelationRequest[] {
  const decoded = typeof value === 'string' ? decodeRelationText(value) : value;
  const list = isList(decoded) ? decoded : isRecord(decoded) ? Object.values(decoded) : [];
  const names = list.includes('all') ? allowedRelations(model, config) : list;
  const requests = names
    .filter((name): name is string => typeof name === 'string' && name.trim() !== '')
    .map(parseRelation);
  if (requests.some(({ segments }) => segments.length > config.maxRelationDepth)) {
    throw badRequest(`Maximum relation depth (${config.maxRelationDepth}) exceeded.`);
  }
  return requests;
}

function decodeRelationText(value: string): unknown {
  const text = value.trim();
  // A bare `all` is not a list; RGC answers it with no relations.
  if (text === '' || text === 'all') return [];
  // What is not JSON is one relation name, and fails later if it does not exist.
  const decoded = decodeJson(text, 'relations', false);
  return typeof decoded === 'string' ? [decoded] : decoded;
}
