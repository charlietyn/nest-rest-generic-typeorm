import { isUtf8 } from 'node:buffer';
import type { INestApplication } from '@nestjs/common';
import { badRequest, CoreConfigurationError, ValidationFailedException } from './errors.js';
import type { HttpRequest } from './request-context.js';
import { isRecord } from './values.js';

export interface LaravelBodyOptions {
  /** Largest JSON body, as Express writes it: `'1mb'` or bytes. Default: Express' own, 100 kB. */
  limit?: string | number;
}

type Next = (error?: unknown) => void;

/** What the application of `@nestjs/platform-express` adds to Nest's own. */
interface ExpressApplication {
  useBodyParser(type: 'json', options: Record<string, unknown>): unknown;
}

const PARSE_FAILED = 'entity.parse.failed';

/** Requests whose JSON body could not be used. Kept aside: a client cannot set or clear it. */
const unreadable = new WeakSet<object>();

/**
 * Answers a malformed, scalar or `null` JSON body as Laravel does: the request reaches its handler
 * with an empty body, so credentials are checked first and validation answers 406 for the fields
 * that are missing. Without it, Nest answers 400 before any guard runs.
 *
 * Call it once, before `init()` or `listen()`. Express only.
 */
export function useLaravelBodies(app: INestApplication, options: LaravelBodyOptions = {}): void {
  if (app.getHttpAdapter().getType() !== 'express') {
    throw new CoreConfigurationError('useLaravelBodies needs the Express platform.');
  }
  (app as unknown as ExpressApplication).useBodyParser('json', { ...options, verify: refuseInvalidUtf8 });
  // Four parameters: Express only then treats it as an error handler.
  app.use((error: unknown, request: { body?: unknown }, _response: unknown, next: Next): void => {
    if (!isRecord(error) || error['type'] !== PARSE_FAILED) {
      next(error);
      return;
    }
    unreadable.add(request);
    request.body = {};
    next();
  });
}

/** `json_decode` fails on invalid UTF-8; Node would store replacement characters instead. */
function refuseInvalidUtf8(_request: unknown, _response: unknown, body: Buffer, encoding: string): void {
  if (/^utf-?8$/i.test(encoding) && !isUtf8(body)) {
    throw Object.assign(new Error('The body is not valid UTF-8.'), { type: PARSE_FAILED });
  }
}

/**
 * Refuses a request whose body was unreadable. Handlers call it after validation, which explains
 * the error better, so that an operation without rules never takes a broken body for an empty one:
 * `sync` would remove every link.
 */
export function assertReadableBody(request: object): void {
  if (!unreadable.has(request)) return;
  throw new ValidationFailedException({ body: ['The body must be a valid JSON object or list.'] });
}

/** Parameters whose text is JSON, with the name Laravel gives them in errors. */
const JSON_PARAMETERS = new Set(['attr', 'eq', 'oper', 'orderby', 'pagination', 'hierarchy']);

/** Node decodes invalid UTF-8 to replacement characters, so it is looked for in the URL itself. */
export function assertUtf8Query(request: Pick<HttpRequest, 'url' | 'originalUrl'>): void {
  const url = request.originalUrl ?? request.url;
  const start = url.indexOf('?');
  if (start < 0 || !/%[89a-f]/i.test(url)) return;
  const pairs = url.slice(start + 1).split('&');
  const nameOf = (pair: string): string => pair.split('=', 1)[0] ?? '';
  for (const pair of pairs) {
    if (validEscapes(pair)) continue;
    const name = nameOf(pair);
    // On its own, `eq` is reported as `attr`, as when its JSON is malformed.
    const shown = name === 'eq' && !pairs.some((other) => nameOf(other) === 'attr') ? 'attr' : name;
    if (JSON_PARAMETERS.has(name)) throw badRequest(`The ${shown} parameter is not valid JSON.`);
    throw badRequest(validEscapes(name) ? `The ${decoded(name)} parameter is not valid UTF-8.` : 'The query is not valid UTF-8.');
  }
}

function validEscapes(text: string): boolean {
  return (text.match(/(?:%[0-9a-f]{2})+/gi) ?? []).every((run) => isUtf8(Buffer.from(run.replaceAll('%', ''), 'hex')));
}

function decoded(name: string): string {
  try {
    return decodeURIComponent(name);
  } catch {
    return name;
  }
}
