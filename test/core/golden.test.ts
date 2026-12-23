import cases from './support/golden.json';
import { queryString, startClient } from './support/client.js';
import type { Client } from './support/client.js';

// Answers recorded from Laravel (rest-generic-class 3.2.0). Cases where NestJS differs on
// purpose are not here: the other tests state what the core does instead.

interface Step {
  method: string;
  path: string;
  query?: Record<string, unknown>;
  rawQuery?: string;
  body?: unknown;
  rawBody?: string;
  headers?: Record<string, string>;
  auth?: string;
  status: number;
  expected: unknown;
}

const USERS = ['ada', 'bruno', 'chloe', 'dario'];

let client: Client;
beforeAll(async () => {
  client = await startClient();
});
afterAll(() => client.close());
beforeEach(() => client.reset());

function credentials(auth = 'ada@example.test'): Record<string, string> {
  if (auth === 'none') return {};
  if (auth.startsWith('bearer:')) return { authorization: `Bearer ${auth.slice(7)}` };
  return { authorization: `Bearer user-${USERS.indexOf(auth.split('@', 1)[0] ?? '') + 1}` };
}

/** Random ids, times and the port are the only parts that change between runs. */
function normalise(value: unknown, path = ''): unknown {
  if (Array.isArray(value)) return value.map((item, index) => normalise(item, `${path}.${index}`));
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, normalise(item, path ? `${path}.${key}` : key)]));
  }
  if (typeof value !== 'string') return value;
  if (/^error\.id$|^meta\.note$/.test(path)) return value.replace(/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/, '<uuid>');
  if (/^(error\.)?timestamp$/.test(path)) return value.replace(/^\d{4}-\d\d-\d\dT[\d:.]+(Z|[+-]\d\d:\d\d)$/, '<iso-datetime>');
  return value.replace(client.baseUrl, '<base>');
}

async function send(step: Step): Promise<{ status: number; body: unknown }> {
  const search = step.rawQuery ?? queryString(step.query);
  const body = step.rawBody ?? (step.body === undefined ? undefined : JSON.stringify(step.body));
  const response = await fetch(`${client.baseUrl}${step.path}${search ? `?${search}` : ''}`, {
    method: step.method,
    headers: {
      accept: 'application/json',
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...credentials(step.auth),
      ...step.headers,
    },
    ...(body === undefined ? {} : { body }),
  });
  const text = await response.text();
  if (text === '') return { status: response.status, body: null };
  try {
    return { status: response.status, body: normalise(JSON.parse(text)) };
  } catch {
    return { status: response.status, body: text };
  }
}

describe('answers recorded from Laravel', () => {
  it.each((cases as { id: string; steps: Step[] }[]).map(({ id, steps }) => [id, steps] as const))(
    '%s',
    async (_id, steps) => {
      for (const step of steps) {
        expect(await send(step)).toEqual({ status: step.status, body: step.expected });
      }
    },
  );
});
