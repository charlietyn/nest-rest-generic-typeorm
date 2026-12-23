/** Who asks, from where and how. Everything that may change an answer is here. */
export interface RequestContext {
  readonly user: unknown;
  readonly userId: string | number | null;
  readonly tenant: string | null;
  readonly channel: string | null;
  readonly method: string;
  /** URL without query string, used in pagination links. */
  readonly url: string;
  /** Route pattern or name. */
  readonly route: string;
  readonly headers: Readonly<Record<string, string | undefined>>;
  readonly query: Readonly<Record<string, unknown>>;
  /** Trusted application code, not a caller: per-role field rules do not apply. */
  readonly internal?: true;
}

/** Work started outside a request: jobs, commands, tests. */
export const SYSTEM_CONTEXT: RequestContext = {
  user: null,
  userId: null,
  tenant: null,
  channel: null,
  method: 'CLI',
  url: '/',
  route: 'cli',
  headers: {},
  query: {},
  internal: true,
};

/** The parts of an HTTP request the core reads; Express and Fastify both provide them. */
export interface HttpRequest {
  readonly method: string;
  readonly url: string;
  readonly originalUrl?: string;
  readonly headers: Readonly<Record<string, string | string[] | undefined>>;
  readonly query?: unknown;
  readonly body?: unknown;
  readonly params?: unknown;
  readonly protocol?: string;
  readonly user?: unknown;
}

/** Builds the context of a request. Applications replace it to supply tenant, channel or identity. */
export type RequestContextFactory = (request: HttpRequest) => RequestContext;

/**
 * Default factory. The tenant is `null`: a header is a claim, not an identity,
 * so only an application that verifies it may set it (the header still varies
 * the cache through `cache.varyHeaders`).
 */
export const defaultRequestContext: RequestContextFactory = (request) => {
  const headers = Object.fromEntries(
    Object.entries(request.headers).map(([name, value]) => [
      name.toLowerCase(),
      Array.isArray(value) ? value.join(',') : value,
    ]),
  );
  const user: unknown = request.user ?? null;
  const path = (request.originalUrl ?? request.url).split('?', 1)[0] ?? '/';
  const query = request.query;
  return {
    user,
    userId: userIdOf(user),
    tenant: null,
    channel: null,
    method: request.method,
    url: `${request.protocol ?? 'http'}://${headers['host'] ?? 'localhost'}${path}`,
    route: path,
    headers,
    query: typeof query === 'object' && query !== null ? { ...query } : {},
  };
};

function userIdOf(user: unknown): string | number | null {
  if (typeof user !== 'object' || user === null) return null;
  const { id, sub } = user as { id?: unknown; sub?: unknown };
  const identity = id ?? sub;
  return typeof identity === 'string' || typeof identity === 'number' ? identity : null;
}
