import type { CoreConfig } from './config.js';
import { CoreConfigurationError, forbidden } from './errors.js';
import { isToOne } from './metadata.js';
import type { ModelDefinition } from './metadata.js';
import type { RelationRequest } from './relation-paths.js';
import type { RequestContext } from './request-context.js';
import { isRecord } from './values.js';

/** Resource a route is authorised against: `admin.mod_security.users`. */
export interface AuthorizationScope {
  readonly guard: string | null;
  readonly action: string | null;
  readonly resource: string | null;
}

/** Bridge to the application's permission system. */
export interface AuthorizationContext {
  /** `null`: this request carries no permission scope and relations are not checked. */
  scope(request: RequestContext): AuthorizationScope | null;
  allowsAny(request: RequestContext, scope: AuthorizationScope, abilities: readonly string[]): boolean | Promise<boolean>;
}

/** Decides which requested relations may be loaded. */
export interface RelationAuthorizer {
  filter(
    model: ModelDefinition,
    relations: readonly RelationRequest[],
    request: RequestContext,
  ): Promise<readonly RelationRequest[]>;
}

/** Decides which fields the caller may not write. */
export interface FieldWriteAuthorizer {
  deniedFields(model: ModelDefinition, user: unknown): readonly string[];
}

/** `authorization.eager_relations=require_read`: each to-many hop needs `{resource}.{hops}.read` or `.manage`. */
export class AbilityRelationAuthorizer implements RelationAuthorizer {
  constructor(
    private readonly config: Pick<CoreConfig, 'authorization' | 'filtering' | 'errors'>,
    private readonly context: AuthorizationContext | null = null,
  ) {}

  async filter(
    model: ModelDefinition,
    relations: readonly RelationRequest[],
    request: RequestContext,
  ): Promise<readonly RelationRequest[]> {
    if (this.config.authorization.eagerRelations !== 'require_read' || relations.length === 0) return relations;
    if (!this.context) {
      throw new CoreConfigurationError(
        'authorization.eagerRelations=require_read needs an AuthorizationContext, but none is bound.',
      );
    }
    const scope = this.context.scope(request);
    if (!scope) return relations;
    const allowed: RelationRequest[] = [];
    for (const relation of relations) {
      const missing = await this.missing(this.context, scope, model, relation.segments, request);
      if (!missing) {
        allowed.push(relation);
      } else if (this.config.filtering.strictRelations) {
        throw forbidden(
          this.config.errors.debug
            ? `Forbidden: relation '${relation.path}' requires one of ${missing.join(', ')}`
            : 'Forbidden',
        );
      }
    }
    return allowed;
  }

  private async missing(
    context: AuthorizationContext,
    scope: AuthorizationScope,
    root: ModelDefinition,
    segments: readonly string[],
    request: RequestContext,
  ): Promise<readonly string[] | null> {
    let model: ModelDefinition | undefined = root;
    for (const [index, name] of segments.entries()) {
      const relation: ModelDefinition['relations'][string] | undefined = model?.relations[name];
      model = relation?.target();
      if (relation && isToOne(relation) && this.config.authorization.eagerRelationsToOne === 'allow') continue;
      if (scope.resource === null) return ['<unresolved resource>'];
      const prefix = [scope.resource, ...segments.slice(0, index + 1)].join('.');
      const abilities = this.config.authorization.relationAbilities.map((suffix) => `${prefix}.${suffix}`);
      const granted = request.user !== null && (await context.allowsAny(request, scope, abilities));
      if (!granted) return abilities;
    }
    return null;
  }
}

/** Fields listed for a role are writable only by holders of that role; superusers bypass it. */
export class RoleFieldWriteAuthorizer implements FieldWriteAuthorizer {
  constructor(
    private readonly rolesOf: (user: unknown) => readonly string[] = rolesOfUser,
    private readonly isSuperuser: (user: unknown) => boolean = (user) => isRecord(user) && user['is_superuser'] === true,
  ) {}

  deniedFields(model: ModelDefinition, user: unknown): readonly string[] {
    const entries = Object.entries(model.fieldsByRole);
    if (entries.length === 0 || this.isSuperuser(user)) return [];
    const roles = this.rolesOf(user);
    const allowed = new Set(entries.filter(([role]) => roles.includes(role)).flatMap(([, fields]) => fields));
    return [...new Set(entries.flatMap(([, fields]) => fields))].filter((field) => !allowed.has(field));
  }
}

/** Role names from the usual user shapes: `roles` as names or `{name}` objects, or a single `role`. */
export function rolesOfUser(user: unknown): readonly string[] {
  if (!isRecord(user)) return [];
  const roles = Array.isArray(user['roles']) ? (user['roles'] as unknown[]) : [user['role']];
  return roles
    .map((role) => (isRecord(role) ? role['name'] : role))
    .filter((role): role is string => typeof role === 'string');
}

/** `off`: `fieldsByRole` is not enforced; `silent` drops the fields (default); `strict` answers 403. */
export type FieldWriteMode = 'off' | 'silent' | 'strict';

/** Removes fields the caller may not write or, in strict mode, rejects the request. */
export function authorizeFields(
  payload: Readonly<Record<string, unknown>>,
  denied: readonly string[],
  mode: FieldWriteMode,
): Record<string, unknown> {
  const attempted = Object.keys(payload).filter((field) => denied.includes(field));
  if (attempted.length && mode === 'strict') {
    throw forbidden(`You are not allowed to modify: ${attempted.join(', ')}`);
  }
  return Object.fromEntries(Object.entries(payload).filter(([field]) => !denied.includes(field)));
}
