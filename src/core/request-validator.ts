import type { ModelDefinition } from './metadata.js';
import type { RequestContext } from './request-context.js';

export interface ValidationInput {
  /** From the handler's metadata: `create`, `bulk_create`, `update`, `bulk_update`, `attach`... */
  readonly scenario: string;
  /** Model whose rules apply: the related one on relation writes. */
  readonly model: ModelDefinition;
  /** Relation being written, when the endpoint belongs to one. */
  readonly relation?: string;
  /** Owner of that relation, for rules such as "unique within this parent". `id` is `null` for the caller. */
  readonly parent?: { readonly model: ModelDefinition; readonly id: string | number | null };
  /** Id in the path. */
  readonly id?: unknown;
  readonly payload: unknown;
  readonly request: RequestContext;
}

/**
 * Validates every write before it starts. Returns the payload to use, possibly
 * coerced, or throws `ValidationFailedException`.
 */
export interface RequestValidator {
  validate(input: ValidationInput): Promise<unknown>;
}
