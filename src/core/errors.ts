import { HttpException } from '@nestjs/common';
import { qualifiedName } from './metadata.js';
import type { ModelDefinition } from './metadata.js';

/**
 * Error raised by the core. `getResponse()` is the JSON body; `raw` bodies are
 * already in their final public shape and no envelope is added to them.
 */
export class CoreHttpException extends HttpException {
  constructor(
    status: number,
    message: string,
    body?: Record<string, unknown>,
  ) {
    super(body ?? { message }, status);
    this.message = message;
    this.raw = body !== undefined;
  }

  readonly raw: boolean;
}

export function badRequest(message: string): CoreHttpException {
  return new CoreHttpException(400, message);
}

export function forbidden(message = 'Forbidden'): CoreHttpException {
  return new CoreHttpException(403, message);
}

export function notFound(message: string): CoreHttpException {
  return new CoreHttpException(404, message);
}

/** `findOrFail` / `firstOrFail`: same text as Eloquent's ModelNotFoundException. */
export function modelNotFound(
  model: Pick<ModelDefinition, 'name' | 'qualifiedName'>,
  ids: readonly unknown[] = [],
): CoreHttpException {
  const suffix = ids.length ? ` ${ids.map((id) => String(id)).join(', ')}` : '.';
  return new CoreHttpException(404, `No query results for model [${qualifiedName(model)}]${suffix}`);
}

/** Validation failure: 406 with one entry per offending field. */
export class ValidationFailedException extends CoreHttpException {
  constructor(
    readonly errors: Record<string, string[]>,
    message = summarise(errors),
    status = 406,
  ) {
    super(status, message, { success: false, message, errors });
  }
}

/** Laravel's ValidationException::summarize. */
function summarise(errors: Record<string, string[]>): string {
  const messages = Object.values(errors).flat();
  const first = messages[0];
  if (first === undefined) return 'The given data was invalid.';
  const rest = messages.length - 1;
  return rest === 0 ? first : `${first} (and ${rest} more ${rest === 1 ? 'error' : 'errors'})`;
}

/** A misconfiguration of the host application, never the client's fault. */
export class CoreConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CoreConfigurationError';
  }
}
