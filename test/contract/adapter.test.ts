import { DataSource } from 'typeorm';
import { TypeOrmConnections } from '../../src/adapter/connections';
import { CoreConfigurationError, runInTransactions } from '../../src/core/index';
import { AuditNotes, Tags, Users } from '../core/support/catalog';
import { startDatabaseClient } from './support/client';
import type { DatabaseClient } from './support/client';
import { catalogEntities } from './support/entities';

let client: DatabaseClient;
beforeAll(async () => {
  client = await startDatabaseClient('_adapter');
});
afterAll(() => client.close());
beforeEach(() => client.reset());

const count = async (table: string, source: DataSource = client.main): Promise<number> => {
  const [row] = (await source.query(`SELECT COUNT(*) AS n FROM ${table}`)) as { n: string | number }[];
  return Number(row?.n);
};
// TypeORM writes NULL on SQLite for a database default the entity does not declare: every value is given.
const PRODUCT = { sku: 'NEW-1', name: 'New', price: '10.00', stock: 1, is_active: true, status: 'draft' };

describe('injection', () => {
  const HOSTILE = [
    `x' OR '1'='1`,
    `"; DROP TABLE users; --`,
    '`; DROP TABLE users; --',
    `]; DROP TABLE users; --`,
    `\\' OR 1=1 --`,
    `:p1 $1 ? @0`,
    `%' UNION SELECT password FROM users --`,
  ];

  it.each(HOSTILE)('sends the value %s as a parameter', async (value) => {
    const before = client.log.statements.length;
    for (const operator of ['=', '!=', 'like', 'ilike', 'in', 'between']) {
      const oper = { and: [`name|${operator}|${operator === 'between' ? `${value},z` : value}`] };
      const { status } = await client.send('GET', '/catalog/tags', { query: { oper } });
      expect([200, 400]).toContain(status);
    }
    const created = await client.send('POST', '/catalog/tags', { body: { name: value.slice(0, 40) } });
    expect(created).toMatchObject({ status: 200, body: { model: { name: value.slice(0, 40) } } });
    expect((await client.send('GET', '/catalog/tags', { query: { attr: { name: value.slice(0, 40) } } })).body.data).toHaveLength(1);
    expect(client.log.statements.slice(before).join('\n')).not.toMatch(/DROP TABLE|UNION SELECT|OR 1=1|OR '1'='1/);
    expect(await count('users')).toBeGreaterThan(0);
  });

  it.each(HOSTILE)('refuses the identifier %s', async (name) => {
    const before = client.log.statements.length;
    for (const query of [
      { oper: { and: [`${name}|=|1`] } },
      { oper: { [name]: { and: ['id|=|1'] } } },
      { orderby: [{ [name]: 'asc' }] },
      { attr: { [name]: 1 } },
      { relations: [name] },
      { aggregate: [{ function: 'max', column: name, as: 'm' }] },
      { aggregate: [{ function: name, column: 'id', as: 'm' }] },
    ]) {
      const { status } = await client.send('GET', '/catalog/products', { query });
      expect({ query, status }).toEqual({ query, status: 400 });
    }
    expect(client.log.statements.length).toBe(before);
    // Any direction but `desc` sorts ascending, as in Laravel; the text goes nowhere.
    expect((await client.send('GET', '/catalog/products', { query: { orderby: [{ id: name }] } })).status).toBe(200);
    expect(client.log.statements.slice(before).join('\n')).not.toContain(name);
  });

  it('never puts an alias of the client in a statement', async () => {
    const before = client.log.statements.length;
    const metric = { function: 'max', column: 'stock', as: 'evil_alias' };
    const global = await client.send('GET', '/catalog/products', { query: { aggregate: [metric] } });
    expect(global.body.data).toHaveProperty('evil_alias');
    const perRow = { with_aggregates: [{ ...metric, relation: 'reviews', column: 'rating' }], orderby: [{ evil_alias: 'desc' }] };
    expect((await client.send('GET', '/catalog/products', { query: perRow })).body.data[0]).toHaveProperty('evil_alias');
    expect(client.log.statements.slice(before).join('\n')).not.toContain('evil_alias');
  });

  it('ignores keys that reach the prototype', async () => {
    const body = JSON.parse('{"name":"proto","__proto__":{"admin":true},"constructor":{"prototype":{"admin":true}}}') as object;
    expect((await client.send('POST', '/catalog/tags', { body })).status).toBe(200);
    expect(({} as { admin?: unknown }).admin).toBeUndefined();
    expect((await client.send('GET', '/catalog/tags', { query: { attr: { constructor: 1 } } })).status).toBe(400);
    expect((await client.send('GET', '/catalog/products/1/constructor')).status).toBe(400);
  });
});

describe('isolation', () => {
  it('stores only fillable columns and never returns hidden ones', async () => {
    const body = { ...PRODUCT, id: 900, deleted_at: '2020-01-01', created_at: '2020-01-01', nope: 1 };
    const { body: created } = await client.send('POST', '/catalog/products', { body });
    expect(created).toHaveProperty('model');
    expect(created.model.id).toBeLessThan(900);
    const [row] = (await client.main.query(`SELECT deleted_at, created_at FROM products WHERE sku = 'NEW-1'`)) as Record<string, unknown>[];
    expect(row?.['deleted_at']).toBeNull();
    expect(JSON.stringify(row)).not.toContain('2020');
    const users = await client.send('GET', '/catalog/users', { query: { select: ['id', 'password'], relations: ['reviews.user'] } });
    expect(JSON.stringify(users.body)).not.toMatch(/password|\$2y/);
  });

  it('reaches only the rows of the parent in the path', async () => {
    const [review] = (await client.main.query('SELECT id, product_id FROM reviews WHERE product_id <> 1')) as { id: number }[];
    const path = `/catalog/products/1/reviews/${review?.id ?? 0}`;
    const before = await count('reviews');
    expect((await client.send('GET', path)).status).toBe(404);
    expect((await client.send('PUT', path, { body: { rating: 1 } })).status).toBeGreaterThanOrEqual(404);
    expect((await client.send('DELETE', path)).status).toBeGreaterThanOrEqual(404);
    expect(await count('reviews')).toBe(before);
  });

  it.each(['1abc', '1.5', ' ', 'true', "1' OR '1'='1"])('does not reach a record with the key %j', async (key) => {
    const before = await count('product_tags');
    const { status } = await client.send('DELETE', `/catalog/products/${encodeURIComponent(key)}`);
    expect([404, 405, 422]).toContain(status);
    expect((await client.send('GET', '/catalog/products/1')).status).toBe(200);
    expect(await count('product_tags')).toBe(before);
  });

  it('caps conditions and depth', async () => {
    const many = { and: Array.from({ length: 101 }, () => 'id|>|0') };
    expect(await client.send('GET', '/catalog/tags', { query: { oper: many } })).toMatchObject({ status: 400 });
    const deep = Array.from({ length: 8 }).reduce<object>((inner) => ({ and: [inner] }), { and: ['id|>|0'] });
    expect(await client.send('GET', '/catalog/tags', { query: { oper: deep } })).toMatchObject({ status: 400 });
  });
});

describe('depth of loaded relations', () => {
  const urls = ['/catalog/categories', '/catalog/categories/3', '/catalog/categories/1/categories'];

  it.each(urls)('sends nothing for a sixth level: %s', async (url) => {
    const load = (levels: number) => {
      const relations = [Array.from({ length: levels }, () => 'parent').join('.')];
      return client.log.of(() => client.send('GET', url, { query: { relations } }));
    };
    expect((await load(5)).result.status).toBe(200);
    const { result, statements } = await load(6);
    expect(result.status).toBe(400);
    expect(statements).toEqual([]);
  });
});

describe('transactions', () => {
  it('undoes a list when one record fails, and says so to the driver', async () => {
    const before = await count('products');
    const products = [PRODUCT, { ...PRODUCT, sku: 'NEW-2', status: 'wrong' }];
    const { result, statements } = await client.log.of(() => client.send('POST', '/catalog/products', { body: { products } }));
    expect(result.status).toBe(422);
    expect(await count('products')).toBe(before);
    if (client.dialect !== 'mssql') expect(statements).toEqual(expect.arrayContaining(['START TRANSACTION', 'ROLLBACK'].map((text) => (client.dialect === 'sqlite' ? text.replace('START', 'BEGIN') : text))));
  });

  it('undoes a sync when one link fails', async () => {
    const links = () => client.send('GET', '/catalog/products/1/tags');
    const before = (await links()).body;
    expect((await client.send('POST', '/catalog/products/1/tags/sync', { body: [2, 999] })).status).toBe(422);
    expect((await links()).body).toEqual(before);
  });

  it('commits and rolls back on the connection of each model', async () => {
    const { adapter } = client;
    const [tags, notes] = [adapter.metadata.describe(Tags), adapter.metadata.describe(AuditNotes)];
    const before = [await count('tags'), await count('audit_notes', client.aux)];
    const write = (fail: boolean) =>
      runInTransactions(adapter, [tags.connection, notes.connection], async (tx) => {
        await adapter.writes.insert(tags, { name: 'both' }, tx(tags.connection));
        await adapter.writes.insert(notes, { code: 'BOTH', message: 'x', severity: 1 }, tx(notes.connection));
        if (fail) throw new Error('stop');
      });
    await expect(write(true)).rejects.toThrow('stop');
    expect([await count('tags'), await count('audit_notes', client.aux)]).toEqual(before);
    await write(false);
    expect([await count('tags'), await count('audit_notes', client.aux)]).toEqual(before.map((rows) => rows + 1));
    await expect(
      adapter.transactions.run(tags.connection, (tx) => adapter.writes.insert(notes, { code: 'X', message: 'x', severity: 1 }, tx)),
    ).rejects.toThrow('cannot be used on connection');
  });

  it('runs after-commit work only after a commit, and frees the connection either way', async () => {
    const { transactions } = client.adapter;
    const calls: string[] = [];
    await transactions.run('main', (tx) => {
      tx.afterCommit(() => void calls.push('committed'));
      calls.push('inside');
      return Promise.resolve();
    });
    for (let round = 0; round < 15; round += 1) {
      await expect(
        transactions.run('main', (tx) => {
          tx.afterCommit(() => void calls.push('never'));
          return Promise.reject(new Error('no'));
        }),
      ).rejects.toThrow('no');
    }
    expect(calls).toEqual(['inside', 'committed']);
    expect(await count('tags')).toBeGreaterThan(0);
  });

  it('drops the cache after a commit and keeps it after a rollback', async () => {
    const list = () => client.log.of(() => client.send('GET', '/rgc/cached/tags'));
    const { result: first } = await list();
    expect((await list()).statements).toEqual([]);
    await client.send('POST', '/catalog/tags', { body: { name: first.body.data[0].name } });
    await expect(
      client.adapter.transactions.run('main', () => Promise.reject(new Error('rolled back'))),
    ).rejects.toThrow('rolled back');
    expect((await list()).statements).toEqual([]);
    await client.send('POST', '/catalog/tags', { body: { name: 'fresh' } });
    const { result, statements } = await list();
    expect(statements).not.toEqual([]);
    expect(result.body.data).toHaveLength(first.body.data.length + 1);
  });
});

describe('values', () => {
  it('keeps exact decimals, UTC dates, booleans and JSON through a write', async () => {
    const values = {
      ...PRODUCT,
      price: '9999999999.99',
      is_active: '0',
      released_on: '2024-02-29',
      available_at: '2024-03-10 02:30:00',
      metadata: { list: [1, null, { deep: 'é🍋' }], empty: {} },
      description: 'line\nquote" \\ 100%',
    };
    const { body } = await client.send('POST', '/catalog/products', { body: values });
    expect(body).toHaveProperty('model');
    const stored = (await client.send('GET', `/catalog/products/${body.model.id}`)).body;
    expect(stored).toMatchObject({
      // SQLite has no exact decimal type.
      price: client.dialect === 'sqlite' ? 9999999999.99 : '9999999999.99',
      is_active: false,
      released_on: '2024-02-29T00:00:00.000000Z',
      available_at: '2024-03-10T02:30:00.000000Z',
      metadata: values.metadata,
      description: values.description,
    });
  });

  it('writes hundreds of records and links in few statements', async () => {
    const tags = Array.from({ length: 450 }, (_value, index) => ({ name: `bulk-${index}` }));
    expect(await client.send('POST', '/catalog/tags', { body: { tags } })).toMatchObject({ status: 200, body: { success: true } });
    const ids = ((await client.send('GET', '/catalog/tags', { query: { oper: ['name|like|bulk-%'] } })).body.data as { id: number }[]).map(({ id }) => id);
    expect(ids).toHaveLength(450);
    const { result, statements } = await client.log.of(() => client.send('POST', '/catalog/products/1/tags/sync', { body: ids }));
    expect(result).toMatchObject({ status: 200, body: { attached: expect.any(Array) as unknown[] } });
    expect(result.body.attached).toHaveLength(450);
    expect(statements.length).toBeLessThan(15);
    const cleared = await client.log.of(() => client.send('POST', '/catalog/products/1/tags/sync', { body: { tags: [] } }));
    expect(cleared.result.body.detached).toHaveLength(450);
    expect(cleared.statements.length).toBeLessThan(15);
  });
});

describe('connections', () => {
  const memory = (name?: string) => new DataSource({ type: 'sqlite', database: ':memory:', entities: catalogEntities('main', 'sqlite'), ...(name ? { name } : {}) });

  it('refuses unknown, repeated and unsupported ones', () => {
    const connections = new TypeOrmConnections([memory()]);
    expect(() => connections.describe('nope')).toThrow(CoreConfigurationError);
    expect(() => connections.register(memory())).toThrow("Two data sources are named 'default'");
    expect(() => connections.register(new DataSource({ type: 'mongodb', name: 'mongo', database: 'x' }))).toThrow("'mongodb' driver is not supported");
  });

  it('asks which connection to use when several declare an entity', async () => {
    const sources = [memory('one'), memory('two')];
    for (const source of sources) await source.initialize();
    const connections = new TypeOrmConnections(sources);
    expect(() => connections.ownerOf(Users)).toThrow("Users is declared by 'one', 'two'");
    expect(connections.ownerOf(Users, 'two').connection).toBe('two');
    expect(() => connections.ownerOf(AuditNotes)).toThrow('No registered data source declares AuditNotes');
    for (const source of sources) await source.destroy();
  });
});
