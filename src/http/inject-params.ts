interface QueryCarrier {
  query?: Record<string, unknown>;
}

/**
 * Express middleware that sets fixed query parameters, the counterpart of the
 * Laravel `inject` middleware. The validation scenario is not among them: it
 * comes from the handler, never from the request.
 */
export function injectParams(values: Readonly<Record<string, string>>) {
  return (request: QueryCarrier, _response: unknown, next: () => void): void => {
    // Express 5 exposes `query` through a getter without a setter: shadow it on this request.
    Object.defineProperty(request, 'query', {
      value: { ...request.query, ...values },
      writable: true,
      enumerable: true,
      configurable: true,
    });
    next();
  };
}
