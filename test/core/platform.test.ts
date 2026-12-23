import {
  AbilityRelationAuthorizer,
  authorizeFields,
  RoleFieldWriteAuthorizer,
  rolesOfUser,
} from '../../src/core/authorization.js';
import type { AuthorizationContext } from '../../src/core/authorization.js';
import { MemoryCacheStore, ReadCache } from '../../src/core/cache.js';
import { resolveCoreConfig } from '../../src/core/config.js';
import { columnValue } from '../../src/core/column-values.js';
import { classifyDatabaseError, detectDriverError } from '../../src/core/database-errors.js';
import { csvOf, exportColumns, exportFilename } from '../../src/core/export.js';
import type { ModelRef } from '../../src/core/metadata.js';
import { CrossConnectionRelation, defineModel, getModelOptions, RestHidden, RestModel } from '../../src/core/model-options.js';
import { parseRelations } from '../../src/core/relation-paths.js';
import { SYSTEM_CONTEXT } from '../../src/core/request-context.js';
import type { RequestContext } from '../../src/core/request-context.js';
import { serializeEntity } from '../../src/core/serializer.js';
import { CommitQueue } from '../../src/core/transactions.js';
import { arrayCount, DatabaseRules, validateRules } from '../../src/core/validation-rules.js';
import { Categories, createCatalogAdapter, Products, Reviews, seedCatalog, Users } from './support/catalog.js';

const adapter = createCatalogAdapter();
const model = (ref: ModelRef) => adapter.metadata.describe(ref);
const { internal: _internal, ...HTTP_CONTEXT } = SYSTEM_CONTEXT;
const request = (extra: Partial<RequestContext> = {}): RequestContext => ({
  ...HTTP_CONTEXT,
  user: { id: 1 },
  userId: 1,
  ...extra,
});

describe('cache', () => {
  const products = [model(Products), model(Categories)];
  const create = (enabled = true) =>
    new ReadCache(new MemoryCacheStore(), resolveCoreConfig({ cache: { enabled } }).cache);
  const key = (cache: ReadCache, extra?: Partial<RequestContext>, params = {}) =>
    cache.key('list_all', products, params, request(extra));

  it('honours the global switch, the service and the caller', () => {
    expect(create(false).uses('list_all', {}, {})).toBe(false);
    expect(create(false).uses('list_all', { enabled: true }, {})).toBe(true);
    expect(create().uses('list_all', {}, {})).toBe(true);
    expect(create().uses('list_all', { enabled: false }, {})).toBe(false);
    expect(create().uses('list_all', {}, { cache: false })).toBe(false);
    expect(create().uses('get_one', { methods: ['list_all'] }, {})).toBe(false);
  });

  it('separates identity, tenant, channel, headers and parameters', async () => {
    const cache = create();
    const keys = [
      await key(cache),
      await key(cache, { userId: 2, user: { id: 2 } }),
      await key(cache, { tenant: 't1' }),
      await key(cache, { channel: 'mobile' }),
      await key(cache, { headers: { 'accept-language': 'es' } }),
      await key(cache, {}, { select: ['id'] }),
    ];
    expect(new Set(keys).size).toBe(keys.length);
    expect(await key(cache)).toBe(keys[0]);
  });

  it('dies when any model it reads from changes', async () => {
    const cache = create();
    let calls = 0;
    const read = () =>
      cache.remember('list_all', products, {}, request(), {}, () => Promise.resolve({ calls: (calls += 1) }));
    expect(await read()).toEqual({ calls: 1 });
    expect(await read()).toEqual({ calls: 1 });
    await cache.invalidate([model(Users)]);
    expect(await read()).toEqual({ calls: 1 });
    await cache.invalidate([model(Categories)]);
    expect(await read()).toEqual({ calls: 2 });
  });

  it('is bypassed for a user without a recognisable id, and survives a broken store', async () => {
    let calls = 0;
    const read = () => Promise.resolve((calls += 1));
    const anonymous = request({ user: { name: 'x' }, userId: null });
    await create().remember('list_all', products, {}, anonymous, {}, read);
    await create().remember('list_all', products, {}, anonymous, {}, read);
    expect(calls).toBe(2);
    const errors: unknown[] = [];
    const broken = { get: () => Promise.reject(new Error('down')), set: () => Promise.reject(new Error('down')) };
    const cache = new ReadCache(broken, resolveCoreConfig().cache, (error) => errors.push(error));
    expect(await cache.remember('list_all', products, {}, request(), {}, read)).toBe(3);
    expect(errors).toHaveLength(1);
  });

  it('bounds the in-process store', async () => {
    const store = new MemoryCacheStore(2);
    for (const name of ['a', 'b', 'c']) await store.set(name, name, 0);
    expect([await store.get('a'), await store.get('c')]).toEqual([undefined, 'c']);
  });
});

describe('authorisation', () => {
  const config = (policy: 'off' | 'require_read', strictRelations = true) =>
    resolveCoreConfig({
      authorization: { eagerRelations: policy },
      filtering: { strictRelations },
      errors: { debug: true },
    });
  const context = (granted: readonly string[]): AuthorizationContext => ({
    scope: () => ({ guard: null, action: 'index', resource: 'catalog.products' }),
    allowsAny: (_request, _scope, abilities) => abilities.some((ability) => granted.includes(ability)),
  });
  const relations = parseRelations(['category', 'reviews'], model(Products), resolveCoreConfig().filtering);
  const filter = async (authorizer: AbilityRelationAuthorizer) =>
    (await authorizer.filter(model(Products), relations, request())).map(({ path }) => path);

  it('needs read or manage on each to-many relation', async () => {
    const strict = config('require_read');
    expect(await filter(new AbilityRelationAuthorizer(strict, context(['catalog.products.reviews.manage'])))).toEqual([
      'category',
      'reviews',
    ]);
    await expect(filter(new AbilityRelationAuthorizer(strict, context([])))).rejects.toMatchObject({
      status: 403,
      message:
        "Forbidden: relation 'reviews' requires one of catalog.products.reviews.read, catalog.products.reviews.manage",
    });
    expect(await filter(new AbilityRelationAuthorizer(config('require_read', false), context([])))).toEqual(['category']);
  });

  it('fails closed without an integration and does nothing when off', async () => {
    await expect(filter(new AbilityRelationAuthorizer(config('require_read')))).rejects.toThrow('AuthorizationContext');
    expect(await filter(new AbilityRelationAuthorizer(config('off')))).toHaveLength(2);
  });

  it('grants fields by the roles the user really has', () => {
    const authorizer = new RoleFieldWriteAuthorizer();
    const denied = (user: unknown) => authorizer.deniedFields(model(Products), user);
    expect(denied(null)).toEqual(['price', 'internal_code', 'stock']);
    expect(denied({ roles: [{ name: 'Administrator' }] })).toEqual(['stock']);
    expect(denied({ role: 'Editor' })).toEqual(['price', 'internal_code']);
    expect(denied({ is_superuser: true })).toEqual([]);
    expect(authorizer.deniedFields(model(Reviews), null)).toEqual([]);
    expect(rolesOfUser({ roles: ['a', { name: 'b' }, 3] })).toEqual(['a', 'b']);
  });

  it('drops or refuses denied fields', () => {
    expect(authorizeFields({ a: 1, b: 2 }, ['b'], 'silent')).toEqual({ a: 1 });
    expect(() => authorizeFields({ a: 1, b: 2 }, ['b'], 'strict')).toThrow('You are not allowed to modify: b');
  });
});

describe('database errors', () => {
  const pg = (code: string, extra = {}) => ({ severity: 'ERROR', code, message: 'secret table', ...extra });
  const mysql = (errno: number, message = '') => ({ errno, sqlState: 'x', message });
  const mssql = (number: number, message = '') => ({ name: 'RequestError', number, message });
  const sqlite = (message: string) => ({ code: 'SQLITE_CONSTRAINT', message });
  const mongo = { name: 'MongoServerError', code: 11000, message: 'E11000 dup key: { email: "a@b" }' };

  it.each([
    ['postgres unique', pg('23505', { detail: 'Key (sku)=(LAP-001) already exists.' }), 409, 'unique', 'sku'],
    ['postgres foreign key', pg('23503', { detail: 'Key (tag_id)=(9) is not present' }), 422, 'foreign_key', 'tag_id'],
    ['postgres not null', pg('23502', { column: 'name' }), 422, 'not_null', 'name'],
    ['postgres type', pg('22P02'), 422, 'invalid_type', undefined],
    ['postgres NUL in a text', pg('22021'), 422, 'invalid_type', undefined],
    ['mysql date', mysql(1525), 422, 'invalid_type', undefined],
    ['mssql overflow', mssql(248), 422, 'out_of_range', undefined],
    ['postgres regexp', pg('2201B'), 422, 'invalid_type', undefined],
    ['postgres serialisation', pg('40001'), 409, 'conflict', undefined],
    ['postgres syntax', pg('42601'), 500, 'statement', undefined],
    ['mysql unique', mysql(1062), 409, 'unique', undefined],
    ['mysql not null', mysql(1048, "Column 'name' cannot be null"), 422, 'not_null', 'name'],
    ['mssql unique', mssql(2627), 409, 'unique', undefined],
    ['mssql check', mssql(547, 'conflicted with the CHECK constraint'), 422, 'check', undefined],
    ['mssql foreign key', mssql(547, 'conflicted with the FOREIGN KEY constraint'), 422, 'foreign_key', undefined],
    ['sqlite unique', sqlite('UNIQUE constraint failed: users.email'), 409, 'unique', 'email'],
    ['mongo unique', mongo, 409, 'unique', 'email'],
    ['connection', { code: 'ECONNREFUSED', message: '10.0.0.1:5432' }, 503, 'connection', undefined],
  ])('%s', (_name, error, status, type, field) => {
    const found = detectDriverError({ cause: { driverError: error } });
    if (!found) throw new Error('not detected');
    const info = classifyDatabaseError(found);
    expect(info).toMatchObject({ status, type });
    expect(info.field).toBe(field);
    expect(JSON.stringify(info)).not.toMatch(/LAP-001|a@b|secret|10\.0\.0\.1/);
  });

  it.each([
    ['integer', '1abc'],
    ['integer', '1.5'],
    ['integer', ''],
    ['decimal', '0x10'],
    ['decimal', 'NaN'],
    ['boolean', 'abc'],
    ['boolean', '2'],
    ['date', 'nonsense'],
    ['date', '2024-02-30'],
    ['datetime', '2024-13-01 00:00:00'],
  ] as const)('refuses a %s column the value %j', (type, value) => {
    for (const dialect of ['postgres', 'mysql', 'mariadb', 'mssql', 'sqlite'] as const) {
      const failure = (() => {
        try {
          return columnValue(value, { name: 'stock', type }, dialect);
        } catch (error) {
          return error;
        }
      })();
      const found = detectDriverError(failure);
      expect(found && classifyDatabaseError(found)).toMatchObject({ status: 422, type: 'invalid_type', field: 'stock' });
    }
  });

  it('accepts what PostgreSQL accepts', () => {
    const read = (type: 'integer' | 'decimal' | 'boolean' | 'string', value: unknown) => columnValue(value, { name: 'x', type }, 'mysql');
    expect([read('integer', ' 12 '), read('integer', -3), read('integer', true)]).toEqual([' 12 ', -3, 1]);
    expect([read('decimal', '1e3'), read('decimal', '.5'), read('decimal', null)]).toEqual(['1e3', '.5', null]);
    expect([read('boolean', 'true'), read('boolean', 0), read('boolean', 'f')]).toEqual([true, false, false]);
    expect(read('string', '1abc')).toBe('1abc');
  });

  it('ignores errors that are not from a driver', () => {
    const circular: Record<string, unknown> = { message: 'x' };
    circular['cause'] = circular;
    expect(detectDriverError(circular)).toBeNull();
    expect(detectDriverError(new TypeError('x'))).toBeNull();
  });
});

describe('serialiser', () => {
  it('reads what is loaded and touches no accessor', () => {
    let touched = 0;
    const entity = Object.defineProperty({ id: 1, name: 'Ada', password: 'hash', skills: Promise.resolve([]) }, 'reviews', {
      enumerable: true,
      get: () => (touched += 1),
    });
    expect(serializeEntity(model(Users), entity)).toEqual({ id: 1, name: 'Ada' });
    expect(touched).toBe(0);
  });

  it('ends on cycles', () => {
    const user: Record<string, unknown> = { id: 1, name: 'Ada' };
    user['reviews'] = [{ id: 5, rating: 4, user }];
    expect(serializeEntity(model(Users), user)).toEqual({
      id: 1,
      name: 'Ada',
      reviews: [{ id: 5, rating: 4, user: { id: 1, name: 'Ada' } }],
    });
  });
});

describe('export', () => {
  it('picks columns, then select, then the fillable ones, never hidden ones', () => {
    const users = model(Users);
    expect(exportColumns(users, 'id,password,name')).toEqual(['id', 'name']);
    expect(exportColumns(users, null, ['email', 'password'])).toEqual(['email']);
    expect(exportColumns(users, null)).toEqual(['name', 'email', 'is_active']);
    expect(exportColumns(users, ['password'])).toEqual(['name', 'email', 'is_active']);
  });

  it('sanitises the filename', () => {
    expect(exportFilename('../../etc/passwd', 'x.xlsx')).toBe('_.._etc_passwd.xlsx');
    expect(exportFilename('a"\r\nX: 1', 'x.pdf')).not.toMatch(/["\r\n:]/);
    expect(exportFilename(['a'], 'x.pdf')).toBe('x.pdf');
  });

  it('writes formulas as text', () => {
    const rows = [{ a: '=1+1', b: '@x' }];
    expect(csvOf({ title: 't', columns: ['a', 'b'], rows }).toString()).toContain(`"'=1+1","'@x"`);
  });
});

describe('after commit', () => {
  it('runs each callback once and reports failures', async () => {
    const errors: unknown[] = [];
    const queue = new CommitQueue((error) => errors.push(error));
    const ran: string[] = [];
    const tx = queue.handle('main', null);
    tx.afterCommit(() => void ran.push('a'));
    tx.afterCommit(() => Promise.reject(new Error('x')));
    tx.afterCommit(() => void ran.push('b'));
    expect(ran).toEqual([]);
    await queue.flush();
    await queue.flush();
    expect(ran).toEqual(['a', 'b']);
    expect(errors).toHaveLength(1);
  });
});

describe('model options', () => {
  class Base {}
  class Child extends Base {}
  registerDecorators();

  function registerDecorators(): void {
    RestModel({ relations: ['notes'], hidden: ['token'] })(Base);
    RestHidden()(Child.prototype, 'secret');
    CrossConnectionRelation({ kind: 'hasMany', target: () => Reviews, localKey: 'id', foreignKey: 'product_id' })(
      Child.prototype,
      'notes',
    );
  }

  const source = {
    ref: Child,
    name: 'Child',
    table: 'children',
    connection: 'main',
    primaryKey: ['id'],
    columns: [{ name: 'id', type: 'integer', nullable: false } as const],
    relations: {},
  };

  it('inherits and merges declarations', () => {
    expect(getModelOptions(Child)).toMatchObject({ relations: ['notes'], hidden: ['token', 'secret'] });
    const defined = defineModel(source, model);
    expect(defined.relations['notes']?.target().name).toBe('Reviews');
    expect(defined).toMatchObject({ allowedRelations: ['notes'], hidden: ['token', 'secret'], perPage: 15 });
  });

  it('refuses declarations that cannot work', () => {
    expect(() => defineModel(source, model, { hierarchy: 'nope' })).toThrow("hierarchy names 'nope'");
    expect(() => defineModel({ ...source, primaryKey: [] }, model)).toThrow('has no primary key');
    const relation = { kind: 'belongsToMany', target: () => Users, localKey: 'id', foreignKey: 'id' } as const;
    expect(() => defineModel({ ...source, relations: { users: relation } }, model)).toThrow('a pivot is required');
  });
});

describe('validation rules', () => {
  const data = createCatalogAdapter();
  const rules = new DatabaseRules(data);
  beforeEach(() => seedCatalog(data));
  const check = async (body: Record<string, unknown>, checks: Parameters<typeof validateRules>[1]) => {
    try {
      await validateRules(body, checks);
      return null;
    } catch (error) {
      return (error as { errors: Record<string, string[]> }).errors;
    }
  };

  it('counts items', async () => {
    const checks = { items: [arrayCount({ min: 2, max: 3 })] };
    expect(await check({ items: [1, 2] }, checks)).toBeNull();
    expect(await check({ items: [1] }, checks)).toHaveProperty('items');
  });

  it('needs every id to exist, in one query', async () => {
    const checks = { ids: [rules.idsExist({ model: Products })] };
    data.calls.length = 0;
    expect(await check({ ids: [1, 2, 3] }, checks)).toBeNull();
    expect(data.calls).toHaveLength(1);
    expect(await check({ ids: [1, 998, 999] }, checks)).toEqual({ ids: ['The following IDs do not exist: 998, 999'] });
  });

  it('sees a record as soon as it is gone', async () => {
    const checks = { ids: [rules.idsExist({ model: Users })] };
    expect(await check({ ids: [4] }, checks)).toBeNull();
    data.database.table('main', 'users').rows.pop();
    expect(await check({ ids: [4] }, checks)).not.toBeNull();
  });
});
