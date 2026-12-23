import type { FilterNode } from '../../src/core/ast.js';
import type { CoreConfigInput } from '../../src/core/config.js';
import type { FilterBudget } from '../../src/core/oper-parser.js';
import { ResourceService } from '../../src/core/resource-service.js';
import { createCoreRuntime } from '../../src/core/runtime.js';
import { createLogAdapter, OperLog } from './support/log-fixture.js';

// Ported from RGC's OperListRelationsTest, OperFilterPipelineTest and QueryContractTest.

function setup(filtering: CoreConfigInput['filtering'] = {}) {
  const adapter = createLogAdapter();
  const runtime = createCoreRuntime({ adapter, config: { filtering } });
  const service = new ResourceService(runtime, OperLog);
  return {
    parse: (oper: unknown, budget?: FilterBudget): FilterNode | null =>
      runtime.filters.parseOper(service.model, oper, budget),
    count: async (oper: unknown): Promise<number> => {
      const { data } = await service.list({ oper, aggregate: [{ function: 'count', column: '*', as: 'n' }] });
      return (data as { n: number }).n;
    },
    normalize: (oper: unknown) => runtime.filters.normalize(oper),
  };
}

const nested = (levels: number): unknown => (levels === 0 ? ['id|>|0'] : { and: [nested(levels - 1)] });
const groups = (levels: number): Record<string, unknown> => {
  let node: Record<string, unknown> = { and: ['id|>|0'] };
  for (let level = 1; level < levels; level += 1) node = { and: node };
  return node;
};

describe('oper: rows', () => {
  const login = 'action|ilike|%login%';
  const cases: [string, unknown, number][] = [
    ['own columns OR', { or: [login, 'ip_address|ilike|%login%'] }, 8],
    ['relation only', { user: { or: ['email|ilike|%admi%'] } }, 11],
    [
      'list AND sibling relation',
      { or: [login, 'ip_address|ilike|%login%'], user: { or: ['email|ilike|%login%'] } },
      0,
    ],
    ['relation node in or list', { or: [login, { user: { or: ['email|ilike|%login%'] } }] }, 8],
    ['dot form in or list', { or: [login, 'user.email|ilike|%login%'] }, 8],
    ['dot form, found by email', { or: ['action|ilike|%admi%', 'user.email|ilike|%admi%'] }, 11],
    ['dot form, nothing matches', { or: ['action|ilike|%zzz%', 'user.email|ilike|%zzz%'] }, 0],
    ['dot form in and list', { and: ['action|ilike|%logout%', 'user.email|ilike|%admi%'] }, 3],
    ['two-hop dot form', { or: ['action|ilike|%zzz%', 'user.role.name|=|admin'] }, 11],
    [
      'group inside a list',
      { or: ['action|=|auth.login', { and: ['action|ilike|%logout%', 'ip_address|=|10.0.0.9'] }] },
      5,
    ],
    [
      'mixed node inside a list',
      { or: ['action|=|auth.login', { and: ['action|ilike|%logout%'], user: { and: ['email|ilike|%admi%'] } }] },
      7,
    ],
    [
      'own-table column is not a relation',
      { or: ['oper_system_logs.action|=|auth.login', 'user.email|ilike|%zzz%'] },
      4,
    ],
    ['legacy object group', { or: { and: ['action|ilike|%logout%', 'ip_address|=|10.0.0.9'] } }, 1],
    ['JSON text', '{"and":["id|=|3"]}', 1],
    ['bare list', ['id|=|3'], 1],
    [
      'relation node keys are AND-ed inside an OR',
      { or: ['action|=|x', { user: { and: ['email|ilike|%admi%'], role: { and: ['name|=|admin'] } } }] },
      11,
    ],
  ];
  it.each(cases)('%s', async (_name, oper, expected) => {
    expect(await setup().count(oper)).toBe(expected);
  });
});

describe('oper: tree', () => {
  it('normalises the legacy shapes', () => {
    const { normalize } = setup();
    expect(normalize(['name|=|Acme'])).toEqual({ and: ['name|=|Acme'] });
    expect(normalize('{"and":["name|=|Acme"]}')).toEqual({ and: ['name|=|Acme'] });
    expect(normalize('')).toEqual({});
  });

  it('turns the dot form into the same relation node', () => {
    const { parse } = setup();
    const strip = (node: FilterNode | null): string =>
      JSON.stringify(node, (key, value: unknown) => (key === 'relation' ? (value as { name: string }).name : value));
    const dot = parse({ or: ['action|like|%a%', 'user.email|like|%b%'] });
    const node = parse({ or: ['action|like|%a%', { user: { and: ['email|like|%b%'] } }] });
    expect(strip(dot)).toBe(strip(node));
    expect(dot).toMatchObject({ kind: 'group', boolean: 'or', children: [{ column: 'action' }, { kind: 'relation' }] });
  });

  it('scopes a relation node to rows that are not trashed', () => {
    expect(setup().parse({ user: { and: ['email|=|x'] } })).toMatchObject({
      kind: 'relation',
      where: { kind: 'group', boolean: 'and', children: [{ column: 'deleted_at', operator: 'isNull' }, { column: 'email' }] },
    });
  });

  it('decodes values by column type and operator', () => {
    const { parse } = setup();
    expect(parse(['id|in|1,2'])).toMatchObject({ operator: 'in', value: [1, 2] });
    expect(parse(['id|between|1,5'])).toMatchObject({ operator: 'between', value: [1, 5] });
    expect(parse(['ip_address|null|'])).toMatchObject({ operator: 'isNull' });
    expect(parse(['action|=|a|b'])).toMatchObject({ operator: 'eq', value: 'a|b' });
  });
});

describe('oper: refusals', () => {
  const cases: [string, unknown, string][] = [
    ['unknown relation, dot form', { or: ['nousuario.email|like|%x%'] }, "Column 'nousuario.email' does not exist on oper_system_logs."],
    ['undeclared relation, dot form', { or: ['role.name|=|admin'] }, "Column 'role.name' does not exist on oper_system_logs."],
    ['undeclared relation, node', { or: [{ role: { and: ['name|=|admin'] } }] }, "Relation 'role' is not allowed for filtering"],
    ['hidden related column, dot form', { or: ['user.password|like|%x%'] }, "Column 'password' of OperLogUser cannot be used to filter."],
    ['hidden related column, node', { user: { or: ['password|like|%x%'] } }, "Column 'password' of OperLogUser cannot be used to filter."],
    ['hidden column in another case', { user: { or: ['PASSWORD|like|%x%'] } }, 'cannot be used to filter.'],
    ['unknown related column', { or: ['user.nope|=|1'] }, "Column 'nope' does not exist on oper_users."],
    ['unknown operator', { or: ['user.email|nope|x'] }, 'The nope value is not a valid operator.'],
    ['exists is not an operator', { and: ['user_id|exists|1'] }, 'is not a valid operator.'],
    ['number in a list', { or: ['action|=|x', 5] }, 'a relation node ({"user": {"and": ["email|ilike|%x%"]}})'],
    ['group that is not a list', { or: ['action|=|x', { and: 'action|=|y' }] }, "Logical operator 'and' must have array value."],
    ['list in a list', { or: ['action|=|x', ['action|=|y']] }, 'Invalid condition format'],
    ['malformed JSON', '{"and":[', 'The oper parameter is not valid JSON.'],
  ];
  it.each(cases)('%s', (_name, oper, message) => {
    expect(() => setup().parse(oper)).toThrow(expect.objectContaining({ status: 400 }) as Error);
    expect(() => setup().parse(oper)).toThrow(message);
  });

  // ORACLE-FINDINGS B1 and B2: field names reach raw SQL and segments call methods in Laravel.
  const payloads = [
    "action) OR 1=1 --",
    "(select password from oper_users limit 1)",
    'action"',
    "oper_system_logs.action) or (1=1",
    "action->'x')::text = (select 1",
  ];
  it.each(payloads.flatMap((field) => ['ilike', 'not ilike', 'ilikeu', 'like', '='].map((op) => [field, op])))(
    'never lets %s through with %s',
    (field, operator) => {
      expect(() => setup().parse([`${field}|${operator}|%x%`])).toThrow(/does not exist/);
      expect(() => setup().parse({ user: { and: [`${field}|${operator}|%x%`] } })).toThrow(/does not exist/);
    },
  );

  it.each(['truncate', 'delete', 'constructor', '__proto__', 'toString', 'user.truncate', 'user.delete'])(
    'never resolves %s as a relation',
    (path) => {
      const oper = JSON.parse(`{"${path}":{"and":["id|=|1"]}}`) as unknown;
      expect(() => setup().parse(oper)).toThrow(expect.objectContaining({ status: 400 }) as Error);
    },
  );
});

describe('oper: limits', () => {
  it('spends one level of depth per relation hop', async () => {
    const { count, parse } = setup({ maxDepth: 2 });
    expect(await count({ or: ['user.email|ilike|%admi%'] })).toBe(11);
    expect(() => parse({ or: ['user.role.name|=|admin'] })).toThrow('Maximum nesting depth (2) exceeded.');
    expect(() => parse({ or: [{ and: ['action|=|x', 'user.email|like|%x%'] }] })).toThrow(
      'Maximum nesting depth (2) exceeded.',
    );
  });

  it('allows five nested groups, not six', () => {
    const { parse } = setup();
    expect(() => parse(groups(5))).not.toThrow();
    expect(() => parse(groups(6))).toThrow('Maximum nesting depth (5) exceeded.');
    expect(() => parse({ user: groups(4) })).not.toThrow();
    expect(() => parse({ user: groups(5) })).toThrow('Maximum nesting depth (5) exceeded.');
    expect(() => parse(nested(50))).toThrow();
  });

  it('counts every condition once', () => {
    const { parse } = setup({ maxConditions: 3 });
    const group = { and: ['action|=|b', 'action|=|c'] };
    expect(() => parse({ or: ['action|=|a', group] })).not.toThrow();
    expect(() => parse({ or: ['action|=|a', group, 'user.email|=|x'] })).toThrow('Maximum conditions (3) exceeded.');
    const budget = { conditions: 0 };
    setup().parse({ or: ['action|=|a', 'user.email|=|x', { user: { and: ['email|=|y', 'email|=|z'] } }] }, budget);
    expect(budget.conditions).toBe(4);
  });
});
