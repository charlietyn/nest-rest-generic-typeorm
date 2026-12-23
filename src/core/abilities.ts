import { SetMetadata } from '@nestjs/common';
import type { CustomDecorator } from '@nestjs/common';
import { badRequest } from './errors.js';
import { isRecord } from './values.js';

/** Metadata key of {@link RestEndpointMetadata}, readable with Nest's `Reflector`. */
export const REST_ENDPOINT = 'rest:endpoint';

/** What a handler does, for permission guards, route catalogues and validation. */
export interface RestEndpointMetadata {
  /** Route action: `index`, `bulk-update`, `create`... */
  readonly action: string;
  /** The caller needs one of these. Relation abilities are prefixed with the relation. */
  readonly abilities: readonly string[];
  /**
   * Relation the endpoint works on. `:relation` means the route parameter of
   * that name.
   */
  readonly relation?: string;
  /** Validation scenario. It never comes from the request. */
  readonly scenario?: string;
  /** Scenario when the body carries a list of records. */
  readonly bulkScenario?: string;
  /** The request chooses the attach mode through `_scenario`. */
  readonly selectsMode?: true;
}

export const RestEndpoint = (metadata: RestEndpointMetadata): CustomDecorator => SetMetadata(REST_ENDPOINT, metadata);

export const RELATION_PARAMETER = ':relation';

export function endpointOf(handler: object): RestEndpointMetadata | undefined {
  return Reflect.getMetadata(REST_ENDPOINT, handler) as RestEndpointMetadata | undefined;
}

export type AttachMode = 'single' | 'bulk' | 'sync' | 'toggle';

const ATTACH_MODES: Readonly<Record<string, AttachMode>> = {
  attach: 'single',
  bulk_attach: 'bulk',
  sync: 'sync',
  toggle: 'toggle',
};

/** Mode of an attach request: `_scenario`, one of a closed list. */
export function attachMode(request: { query?: unknown; body?: unknown }): AttachMode {
  const body = isRecord(request.body) ? request.body['_scenario'] : undefined;
  const requested = body ?? (isRecord(request.query) ? request.query['_scenario'] : undefined) ?? 'attach';
  const mode =
    typeof requested === 'string' && Object.prototype.hasOwnProperty.call(ATTACH_MODES, requested)
      ? ATTACH_MODES[requested]
      : undefined;
  if (!mode) throw badRequest(`Unknown attach mode. Allowed: ${Object.keys(ATTACH_MODES).join(', ')}.`);
  return mode;
}

/** Ability segment of a relation: kebab-case, like Laravel's route names. */
export const abilitySegment = (relation: string): string => relation.replace(/_/g, '-');

/**
 * Abilities a request needs, any of which is enough: `update`, or `tags.add`
 * and `tags.manage` for a relation. A guard prefixes them with
 * `<channel>.<module>.<entity>.`. `null` when the handler declares none.
 */
export function requiredAbilities(
  handler: object,
  request: { params?: unknown; query?: unknown; body?: unknown },
): readonly string[] | null {
  const endpoint = endpointOf(handler);
  if (!endpoint) return null;
  const { relation } = endpoint;
  if (relation === undefined) return endpoint.abilities;
  const parameter = isRecord(request.params) ? request.params['relation'] : undefined;
  const name = relation === RELATION_PARAMETER ? parameter : relation;
  if (typeof name !== 'string' || name === '') return [];
  // Sync and toggle also remove links: the right to add is not enough.
  const mode = endpoint.selectsMode ? attachMode(request) : 'single';
  const abilities = mode === 'sync' || mode === 'toggle' ? ['manage'] : endpoint.abilities;
  return abilities.map((ability) => `${abilitySegment(name)}.${ability}`);
}

/** Every ability a controller can require, for permission catalogues. `relations` are its configured ones. */
export function listAbilities(controller: { prototype: object }, relations: readonly string[] = []): string[] {
  const abilities = new Set<string>();
  const seen = new Set<string>();
  let prototype: object | null = controller.prototype;
  while (prototype && prototype !== Object.prototype) {
    for (const name of Object.getOwnPropertyNames(prototype)) {
      if (seen.has(name)) continue;
      seen.add(name);
      const handler: unknown = Object.getOwnPropertyDescriptor(prototype, name)?.value;
      const endpoint = typeof handler === 'function' ? endpointOf(handler) : undefined;
      if (!endpoint) continue;
      const { relation } = endpoint;
      const prefixes = relation === RELATION_PARAMETER ? relations : relation === undefined ? [null] : [relation];
      for (const prefix of prefixes) {
        for (const ability of endpoint.abilities) {
          abilities.add(prefix === null ? ability : `${abilitySegment(prefix)}.${ability}`);
        }
      }
    }
    prototype = Object.getPrototypeOf(prototype) as object | null;
  }
  return [...abilities].sort();
}
