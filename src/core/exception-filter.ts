import { randomUUID } from 'node:crypto';
import { Catch, HttpException, Logger } from '@nestjs/common';
import type { ArgumentsHost, ExceptionFilter } from '@nestjs/common';
import { classifyDatabaseError, detectDriverError } from './database-errors.js';
import type { DriverError } from './ports.js';
import { isRecord, text } from './values.js';

export interface RestExceptionFilterOptions {
  /** `host`: `{error:{id,message,timestamp}}`, the generated Laravel app. `laravel`: `{message}`. */
  envelope?: 'host' | 'laravel';
  /** Adds `meta.note` with the error id. Default: outside production, like the Laravel handler. */
  meta?: boolean;
  /** The adapter's own recognition of driver errors. */
  driverError?: (error: unknown) => DriverError | null;
}

interface Answer {
  readonly status: number;
  readonly body: Record<string, unknown>;
}

interface HttpResponse {
  headersSent?: boolean;
  status(code: number): HttpResponse;
  json?(body: unknown): unknown;
  send(body: unknown): unknown;
}

/**
 * Answers every error with Laravel's envelope and status. Unexpected and
 * database errors are logged under the id the client receives; their details
 * never reach the client.
 */
@Catch()
export class RestExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger(RestExceptionFilter.name);

  constructor(private readonly options: RestExceptionFilterOptions = {}) {}

  catch(exception: unknown, host: ArgumentsHost): void {
    const http = host.switchToHttp();
    const response = http.getResponse<HttpResponse>();
    if (response.headersSent) {
      this.logger.error(`Error after the response started: ${describe(exception)}`);
      return;
    }
    const request = http.getRequest<{ url?: string; originalUrl?: string }>();
    const { status, body } = this.answer(exception, (request.originalUrl ?? request.url ?? '').split('?', 1)[0] ?? '');
    const sent = response.status(status);
    if (typeof sent.json === 'function') sent.json(body);
    else sent.send(body);
  }

  private answer(exception: unknown, path: string): Answer {
    const id = randomUUID();
    if (exception instanceof HttpException) return this.http(exception, id, path);

    const status = frameworkStatus(exception);
    if (status !== undefined) return { status, body: this.envelope(id, 'The request could not be read.') };

    const driver = this.options.driverError?.(exception) ?? detectDriverError(exception);
    if (driver) return this.database(driver, id);

    this.logger.error(`[${id}] ${describe(exception)}`, exception instanceof Error ? exception.stack : undefined);
    return { status: 500, body: this.envelope(id, 'Request processing error') };
  }

  private http(exception: HttpException, id: string, path: string): Answer {
    const status = exception.getStatus();
    const body = exception.getResponse();
    if (status >= 500) this.logger.error(`[${id}] ${describe(exception)}`, exception.stack);
    // Bodies that already have their public shape: validation errors, relation not found.
    if (isRecord(body) && (body['success'] === false || isRecord(body['error']))) {
      const final = body['errors'] === undefined ? body : { ...body, timestamp: timestamp() };
      return { status, body: final };
    }
    const raw: unknown = isRecord(body) ? body['message'] : body;
    let message = Array.isArray(raw) ? raw.map(text).join(', ') : text(raw);
    if (status === 404 && /^Cannot [A-Z]+ \//.test(message)) {
      message = `The route ${path.replace(/^\//, '')} could not be found.`;
    }
    return { status, body: this.envelope(id, message || 'Request processing error') };
  }

  private database(driver: DriverError, id: string): Answer {
    const info = classifyDatabaseError(driver);
    this.logger.error(`[${id}] Database error ${driver.code}: ${[driver.message, driver.detail].filter(Boolean).join(' | ')}`);
    if (info.type === 'statement' || info.type === 'unknown') {
      return { status: info.status, body: this.envelope(id, info.message) };
    }
    return {
      status: info.status,
      body: this.envelope(id, info.message, {
        code: info.code,
        type: 'database_error',
        severity: info.severity,
        constraint: info.type,
        ...(info.field === undefined ? {} : { field: info.field }),
        ...(info.hint === undefined ? {} : { hint: info.hint }),
      }),
    };
  }

  private envelope(id: string, message: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
    if (this.options.envelope === 'laravel') return { message };
    // Laravel's database answers carry no `meta`.
    const meta = !('code' in extra) && (this.options.meta ?? process.env['NODE_ENV'] !== 'production');
    return {
      error: { id, ...extra, message, timestamp: timestamp() },
      ...(meta ? { meta: { note: `Error ID: ${id}` } } : {}),
    };
  }
}

/** Client errors raised by the HTTP layer itself (malformed JSON, body too large). */
function frameworkStatus(exception: unknown): number | undefined {
  if (!isRecord(exception) || !('expose' in exception || 'validation' in exception || 'type' in exception)) return undefined;
  const status = exception['statusCode'] ?? exception['status'];
  return typeof status === 'number' && status >= 400 && status < 500 ? status : undefined;
}

function describe(exception: unknown): string {
  return exception instanceof Error ? `${exception.name}: ${exception.message}` : text(exception);
}

/** `now()->toIso8601String()`. */
function timestamp(): string {
  return new Date().toISOString().replace(/\.\d{3}Z$/, '+00:00');
}
