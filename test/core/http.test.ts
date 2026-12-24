import ExcelJS from 'exceljs';
import { listAbilities, requiredAbilities } from '../../src/core/abilities.js';
import { SYSTEM_CONTEXT } from '../../src/core/request-context.js';
import type { RequestContext } from '../../src/core/request-context.js';
import { createCoreRuntime } from '../../src/core/runtime.js';
import { RelationService } from '../../src/core/relation-service.js';
import { ResourceService } from '../../src/core/resource-service.js';
import { RestController } from '../../src/core/rest-controller.js';
import { createCatalogApp } from './support/app.js';
import { Categories, Products, Tags } from './support/catalog.js';
import { startClient } from './support/client.js';
import type { Client, Json } from './support/client.js';

let client: Client;
beforeAll(async () => {
  client = await startClient();
});
afterAll(() => client.close());
beforeEach(() => client.reset());

const ids = (rows: Json): number[] => (rows as { id: number }[]).map(({ id }) => id);
const PRODUCT = { sku: 'NEW-1', name: 'New', price: '10.00' };

describe('resource endpoints', () => {
  it('lists, pages and follows cursors', async () => {
    const page = await client.send('GET', '/catalog/tags', { query: { pagination: { page: 2, pageSize: 2 } } });
    expect(page.status).toBe(200);
    expect(page.body).toMatchObject({ current_page: 2, total: 5, per_page: 2, from: 3, to: 4 });
    const seen: number[] = [];
    let cursor: string | null = null;
    do {
      const query: Record<string, unknown> = { pagination: { infinity: true, pageSize: 2 }, ...(cursor ? { cursor } : {}) };
      const { body } = await client.send('GET', '/catalog/tags', { query });
      seen.push(...ids(body.data));
      cursor = body.next_cursor;
    } while (cursor);
    expect(seen).toEqual([1, 2, 3, 4, 5]);
  });

  it('shows, gets one and answers 404 with the model', async () => {
    expect((await client.send('GET', '/catalog/users/1')).body).toEqual({
      id: 1,
      name: 'Ada Admin',
      email: 'ada@example.test',
      is_active: true,
    });
    expect((await client.send('GET', '/catalog/tags/one', { query: { attr: { name: 'eco' } } })).body.data.id).toBe(4);
    const missing = await client.send('GET', '/catalog/users/99');
    expect(missing.status).toBe(404);
    expect(missing.body.error.message).toBe('No query results for model [Modules\\Core\\Models\\Users] 99');
  });

  it('creates one or many with 200, all or nothing', async () => {
    const one = await client.send('POST', '/catalog/products', { body: PRODUCT });
    expect(one.status).toBe(200);
    expect(one.body).toMatchObject({ success: true, model: { id: 13, sku: 'NEW-1' } });
    const products = [{ ...PRODUCT, sku: 'B-1' }, { ...PRODUCT, sku: 'B-2', price: '-1' }];
    client.adapter.calls.length = 0;
    const failed = await client.send('POST', '/catalog/products', { body: { products } });
    expect(failed.status).toBe(422);
    expect(client.adapter.calls).toContain('rollback main');
    expect((await client.send('GET', '/catalog/products', { query: { attr: { sku: 'B-1' } } })).body.data).toEqual([]);
  });

  it('validates without writing', async () => {
    const answer = await client.send('POST', '/catalog/products/validate', { body: { name: 'x' } });
    expect(answer.status).toBe(406);
    expect(answer.body).toMatchObject({ success: false, errors: { sku: ['The sku field is required.'] } });
    expect((await client.send('POST', '/catalog/products/validate', { body: PRODUCT })).body).toEqual({ success: true });
    expect(client.adapter.calls.filter((call) => /insert|update/.test(call))).toEqual([]);
  });

  it('updates one, many and by PATCH', async () => {
    const update = await client.send('PUT', '/catalog/products/1', { body: { id: 1, name: 'A' } });
    expect(update).toMatchObject({ status: 200, body: { success: true, model: { id: 1, name: 'A' } } });
    expect((await client.send('PATCH', '/catalog/products/1', { body: { id: 1, name: 'B' } })).status).toBe(200);
    const products = [
      { id: 1, stock: 1 },
      { id: 2, stock: 2 },
    ];
    const many = await client.send('POST', '/catalog/products/bulk-update', { body: { products } });
    expect(many.body).toMatchObject({ success: true, models: [{ model: { stock: 1 } }, { model: { stock: 2 } }] });
  });

  it('never writes unknown, managed or key columns from the payload', async () => {
    const body = { id: 1, name: 'A', deleted_at: '2020-01-01', created_at: '2020-01-01', nope: 1 };
    expect((await client.send('PUT', '/catalog/products/1', { body })).status).toBe(200);
    expect(client.adapter.database.table('main', 'products').rows[0]).toMatchObject({ deleted_at: null, name: 'A' });
    expect(client.adapter.database.table('main', 'products').rows[0]).not.toHaveProperty('nope');
  });

  it('soft deletes, restores and force deletes', async () => {
    expect((await client.send('DELETE', '/catalog/products/9')).body).toMatchObject({ success: true, model: { id: 9 } });
    expect((await client.send('GET', '/catalog/products/9')).status).toBe(404);
    expect((await client.send('POST', '/catalog/products/9/restore')).body).toMatchObject({ success: true });
    expect((await client.send('GET', '/catalog/products/9')).status).toBe(200);
    expect((await client.send('DELETE', '/catalog/products/delete-by-id', { body: { ids: [9, 10] } })).body).toEqual({
      success: true,
    });
    expect((await client.send('POST', '/catalog/products/restore', { body: { ids: [9, 10] } })).body.models).toHaveLength(2);
    expect((await client.send('DELETE', '/catalog/products/9/force-delete')).status).toBe(200);
    expect((await client.send('POST', '/catalog/products/9/restore')).status).toBe(404);
    expect((await client.send('DELETE', '/catalog/products/force-delete', { body: { ids: [10] } })).status).toBe(200);
    expect((await client.send('POST', '/catalog/tags/1/restore')).status).toBe(404);
  });

  it('ignores soft_delete: trashed rows are not listed to every caller', async () => {
    for (const mode of ['with', 'only', 'true']) {
      const { body } = await client.send('GET', '/catalog/products', { query: { soft_delete: mode } });
      expect(ids(body.data)).not.toContain(11);
    }
  });

  it('exports xlsx and pdf without hidden columns', async () => {
    const file = await client.send('GET', '/catalog/users/export-excel', { query: { select: ['id', 'email', 'password'] } });
    expect(file.headers.get('content-type')).toContain('spreadsheetml');
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(file.bytes as unknown as Parameters<typeof workbook.xlsx.load>[0]);
    expect(workbook.worksheets[0]?.getRow(1).values).toEqual([undefined, 'id', 'email']);
    const pdf = await client.send('GET', '/catalog/users/export-pdf');
    expect(pdf.bytes.subarray(0, 5).toString()).toBe('%PDF-');
    expect(client.adapter.calls.length).toBeGreaterThan(0);
  });
});

describe('composite keys', () => {
  const path = '/catalog/product-prices';

  it('addresses exactly one record', async () => {
    expect((await client.send('GET', `${path}/1,USD`)).body).toMatchObject({ currency: 'USD', amount: '1499.99' });
    const update = await client.send('PUT', `${path}/1,USD`, { body: { id: '1,USD', amount: '5.00' } });
    expect(update.body).toMatchObject({ success: true, model: { currency: 'USD', amount: '5.00' } });
    expect((await client.send('GET', `${path}/1,EUR`)).body.amount).toBe('1399.99');
    expect((await client.send('DELETE', `${path}/1,EUR`)).status).toBe(200);
    expect((await client.send('GET', path)).body.data).toHaveLength(3);
    const body = { ids: [{ product_id: 2, currency: 'EUR' }] };
    expect((await client.send('DELETE', `${path}/delete-by-id`, { body })).body).toEqual({ success: true });
    expect((await client.send('GET', path)).body.data).toHaveLength(2);
  });

  it('refuses part of a key and touches nothing', async () => {
    for (const method of ['GET', 'PUT', 'DELETE']) {
      const answer = await client.send(method, `${path}/1`, method === 'PUT' ? { body: { amount: '5.00' } } : {});
      expect(answer.status).toBe(400);
      expect(answer.body.error.message).toContain('(product_id,currency)');
    }
    expect((await client.send('DELETE', `${path}/delete-by-id`, { body: { ids: [1] } })).status).toBe(400);
    expect((await client.send('GET', path)).body.data).toHaveLength(4);
  });

  it('works under a parent', async () => {
    const related = '/catalog/products/1/product_prices';
    expect((await client.send('GET', `${related}/1,EUR`)).body.amount).toBe('1399.99');
    expect((await client.send('GET', `${related}/2,EUR`)).status).toBe(404);
    expect((await client.send('GET', `${related}/1`)).status).toBe(400);
  });
});

describe('relation endpoints', () => {
  const reviews = '/catalog/products/1/reviews';

  it('lists and shows within the parent', async () => {
    expect(ids((await client.send('GET', reviews)).body.data)).toEqual([1, 2]);
    expect((await client.send('GET', `${reviews}/1`)).body.id).toBe(1);
    expect((await client.send('GET', `${reviews}/3`)).status).toBe(404);
    expect((await client.send('GET', '/catalog/products/99/reviews')).status).toBe(404);
  });

  it('creates with 201 and binds the record to the parent', async () => {
    const one = await client.send('POST', reviews, { body: { user_id: 1, rating: 5, product_id: 2 } });
    expect(one).toMatchObject({ status: 201, body: { success: true, model: { product_id: 1, rating: 5 } } });
    const bulk = { reviews: [{ user_id: 4, rating: 1 }, { rating: 2 }] };
    const many = await client.send('POST', `${reviews}/bulk`, { body: bulk });
    expect(many.status).toBe(201);
    expect(many.body.models).toHaveLength(2);
  });

  it('updates and deletes only what belongs to the parent', async () => {
    const update = await client.send('PUT', `${reviews}/1`, { body: { rating: 1 } });
    expect(update.body).toMatchObject({ success: true, model: { id: 1, rating: 1, product_id: 1 } });
    expect((await client.send('PUT', `${reviews}/3`, { body: { rating: 1 } })).status).toBe(404);
    const body = { reviews: [{ id: 1, rating: 2 }, { id: 3, rating: 2 }] };
    const many = await client.send('PUT', `${reviews}/bulk`, { body });
    expect(many.body).toMatchObject({ success: false, models: [{ id: 1, rating: 2 }], error: { not_found_ids: [3] } });
    expect((await client.send('DELETE', `${reviews}/3`)).status).toBe(404);
    expect((await client.send('DELETE', `${reviews}/1`)).body).toMatchObject({ success: true, model: { id: 1 } });
    const removed = await client.send('DELETE', `${reviews}/bulk`, { body: { reviews: [2, 3] } });
    expect(removed.body).toMatchObject({ success: false, models: [{ id: 2 }], error: { not_found_ids: [3] } });
    expect((await client.send('GET', '/catalog/reviews/3')).status).toBe(200);
  });

  it('moves a record to another parent only where the endpoint allows it', async () => {
    const moved = await client.send('PUT', `${reviews}/1`, { body: { product_id: 8, user_id: 1 } });
    expect(moved.body.model.product_id).toBe(8);
    const kept = await client.send('PUT', '/catalog/categories/3/products/1', { body: { category_id: 5, name: 'x' } });
    expect(kept.body.model).toMatchObject({ category_id: 3, name: 'x' });
  });

  it('exports a relation; the client cannot choose a template', async () => {
    const query = { filename: '../a b.xlsx', template: 'errors.500', columns: ['rating'] };
    const file = await client.send('GET', `${reviews}/export/excel`, { query });
    expect(file.status).toBe(200);
    expect(file.headers.get('content-disposition')).not.toMatch(/\.\.\//);
    const [plain, named] = await Promise.all(
      [{}, { template: '../../etc/passwd' }].map((extra) => client.send('GET', `${reviews}/export/pdf`, { query: extra })),
    );
    expect(plain?.status).toBe(200);
    expect(named?.bytes.subarray(0, 5).toString()).toBe('%PDF-');
  });

  it('refuses relations that are not configured', async () => {
    for (const name of ['category', 'truncate', 'constructor', '__proto__']) {
      expect((await client.send('GET', `/catalog/products/1/${name}`)).status).toBe(400);
    }
    expect(client.adapter.database.table('main', 'products').rows).toHaveLength(12);
  });
});

describe('pivot endpoints', () => {
  const tags = '/catalog/products/1/tags';
  const links = () =>
    client.adapter.database
      .table('main', 'product_tags')
      .rows.filter((row) => row['product_id'] === 1)
      .map((row) => [row['tag_id'], row['position']]);

  it('returns the declared pivot attributes', async () => {
    expect((await client.send('GET', tags)).body.data[0]).toEqual({
      id: 1,
      name: 'new',
      color: 'green',
      product_tags: { product_id: 1, tag_id: 1, position: 1, is_primary: true },
    });
  });

  it('attaches one or many with whitelisted attributes', async () => {
    const one = await client.send('POST', `${tags}/attach`, { body: { tag_id: 2, position: 7, product_id: 5, x: 1 } });
    expect(one).toMatchObject({ status: 200, body: { attached: [2] } });
    expect((await client.send('POST', `${tags}/attach/bulk`, { body: [4, { tag_id: 5, position: 9 }] })).body).toEqual({
      attached: [4, 5],
    });
    expect(links()).toEqual([[1, 1], [3, 2], [2, 7], [4, 0], [5, 9]]);
  });

  it('syncs and toggles', async () => {
    const sync = await client.send('POST', `${tags}/sync`, { body: [{ tag_id: 1, position: 5 }, 2] });
    expect(sync.body).toEqual({ attached: [2], detached: [3], updated: [1] });
    expect((await client.send('POST', `${tags}/toggle`, { body: [1, 4] })).body).toEqual({ attached: [4], detached: [1] });
    const asMode = await client.send('POST', `${tags}/attach`, { query: { _scenario: 'sync' }, body: { 3: { position: 1 } } });
    expect(asMode.body).toEqual({ attached: [3], detached: [2, 4], updated: [] });
    expect((await client.send('POST', `${tags}/attach`, { query: { _scenario: 'none' }, body: [3] })).status).toBe(400);
  });

  it('updates the pivot and detaches', async () => {
    const update = await client.send('PUT', `${tags}/1/pivot`, { body: { position: 8, tag_id: 5 } });
    expect(update.body).toMatchObject({ id: 1, product_tags: { tag_id: 1, position: 8 } });
    expect(await client.send('PUT', `${tags}/2/pivot`, { body: { position: 8 } })).toMatchObject({ status: 200, body: {} });
    const many = await client.send('PUT', `${tags}/pivot/bulk`, { body: [{ tag_id: 3, position: 4 }, { tag_id: 2, position: 1 }] });
    expect(many.body).toMatchObject([{ id: 3 }, null]);
    expect((await client.send('DELETE', `${tags}/detach/1`)).body).toEqual({ detached: 1 });
    expect((await client.send('DELETE', `${tags}/detach/bulk`, { body: [3, 4] })).body).toEqual({ detached: 1 });
    expect(links()).toEqual([]);
    expect((await client.send('GET', '/catalog/tags/1')).status).toBe(200);
  });

  it('assigns through the plain routes when the relation only writes links', async () => {
    const assigned = '/rgc/products/1/tags';
    expect(await client.send('POST', assigned, { body: { tag_id: 2 } })).toMatchObject({ status: 200, body: { attached: [2] } });
    expect((await client.send('POST', `${assigned}/bulk`, { body: { tags: [4, 5] } })).body).toEqual({ attached: [4, 5] });
    expect((await client.send('DELETE', `${assigned}/2`)).body).toEqual({ detached: 1 });
    expect((await client.send('DELETE', `${assigned}/bulk`, { body: { tags: [4, 9] } })).body).toEqual({ detached: 1 });
    expect((await client.send('GET', '/catalog/tags')).body.data).toHaveLength(5);
  });

  it('rolls everything back when one link fails', async () => {
    expect((await client.send('POST', `${tags}/sync`, { body: [2, 999] })).status).toBe(422);
    expect(links()).toEqual([[1, 1], [3, 2]]);
  });

  it('refuses pivot operations on other relations', async () => {
    expect((await client.send('POST', '/catalog/products/1/reviews/sync', { body: [1] })).status).toBe(400);
  });

  it('uses the caller as parent only on the user resource', async () => {
    const own = await client.send('GET', '/catalog/users/skills', { user: 2 });
    expect(ids(own.body.data)).toEqual([1, 4]);
    expect((await client.send('GET', '/catalog/users/skills/3', { user: 2 })).status).toBe(404);
    expect((await client.send('GET', '/catalog/users/2/skills')).body.data).toHaveLength(2);
  });
});

describe('protections', () => {
  it.each([
    ['filter', { oper: ['password|ilike|%a%'] }],
    ['attr', { attr: { password: 'x' } }],
    ['sort', { orderby: [{ password: 'asc' }] }],
    ['aggregate', { aggregate: [{ function: 'max', column: 'password', as: 'm' }] }],
    ['raw SQL in ilike', { oper: ["name) or (select 1)=(1|ilike|%a%"] }],
    ['raw SQL in ilikeu', { oper: ["(select password from users limit 1)|ilikeu|%a%"] }],
    ['relation method', { relations: ['reviews.truncate'] }],
    ['relation method in a sort', { orderby: [{ 'reviews.truncate.id': 'asc' }] }],
  ])('answers 400 before any query: %s', async (_name, query) => {
    expect((await client.send('GET', '/catalog/users', { query })).status).toBe(400);
    expect(client.adapter.calls).toEqual([]);
  });

  it('drops hidden columns from projections', async () => {
    const select = await client.send('GET', '/catalog/users/1', { query: { select: ['id', 'password'] } });
    expect(select.body).toEqual({ id: 1 });
    const query = { relations: ['user:id,password'], attr: { id: 1 }, select: ['id'] };
    expect((await client.send('GET', '/catalog/reviews', { query })).body.data).toEqual([{ id: 1, user: { id: 2 } }]);
  });

  it('takes the scenario from the handler, never from the client', async () => {
    const evasion = { _scenario: 'none', _specific: true };
    const answer = await client.send('POST', '/catalog/products', { query: evasion, body: { ...evasion, name: 'x' } });
    expect(answer.status).toBe(406);
    expect(client.validator.seen.map(({ scenario }) => scenario)).toEqual(['create']);
  });

  it('hides driver details and logs them under the id the client gets', async () => {
    const duplicate = await client.send('POST', '/catalog/product-prices', {
      body: { product_id: 1, currency: 'EUR', amount: '1.00' },
    });
    expect(duplicate.status).toBe(409);
    expect(duplicate.body.error).toMatchObject({ code: '23505', constraint: 'unique' });
    expect(JSON.stringify(duplicate.body)).not.toMatch(/product_prices|1, EUR/);
    expect(client.logs.join('\n')).toContain(duplicate.body.error.id);
    client.adapter.failNextWrite = new Error('password=hunter2 at 10.0.0.1');
    const failure = await client.send('POST', '/catalog/tags', { body: { name: 'x' } });
    expect(failure.status).toBe(500);
    expect(JSON.stringify(failure.body)).not.toContain('hunter2');
    expect(client.logs.join('\n')).toContain('hunter2');
  });

  it('needs credentials and answers 405 for other verbs', async () => {
    expect((await client.send('GET', '/catalog/tags', { user: null })).status).toBe(401);
    expect((await client.send('DELETE', '/catalog/tags')).status).toBe(405);
  });

  it('answers 404 behind a catch-all that only passes requests on, and 405 for the routes that exist', async () => {
    const { app } = await createCatalogApp();
    // How Nest mounts a middleware given with a method, such as the request context of @mikro-orm/nestjs.
    const express = app.getHttpAdapter().getInstance() as {
      all(path: string, handler: (request: unknown, response: unknown, next: () => void) => void): void;
    };
    express.all('/{*all}', (_request, _response, next) => next());
    await app.listen(0, '127.0.0.1');
    try {
      const send = async (method: string, path: string) => {
        const answer = await fetch(`${await app.getUrl()}/admin/${path}`, { method });
        return { status: answer.status, message: method === 'HEAD' ? '' : ((await answer.json()) as Json).error.message };
      };
      for (const method of ['GET', 'POST', 'DELETE']) {
        expect(await send(method, 'does-not-exist')).toEqual({
          status: 404,
          message: 'The route admin/does-not-exist could not be found.',
        });
      }
      expect((await send('HEAD', 'does-not-exist')).status).toBe(404);
      expect(await send('DELETE', 'catalog/tags')).toEqual({
        status: 405,
        message: 'The DELETE method is not supported for route admin/catalog/tags. Supported methods: GET, HEAD, POST.',
      });
    } finally {
      await app.close();
    }
  });
});

describe('bulk create chosen by its list (D20)', () => {
  const rows = () => client.adapter.database.table('main', 'products').rows.length;
  const bulk = (products: object[], options = {}) => client.send('POST', '/catalog/products', { body: { products }, ...options });

  it('needs no _scenario and ignores the one of the client', async () => {
    expect((await bulk([PRODUCT, { ...PRODUCT, sku: 'NEW-2' }])).body).toMatchObject({ success: true, 0: { model: { sku: 'NEW-1' } } });
    await bulk([{ name: 'x' }], { query: { _scenario: 'create' } });
    expect(client.validator.seen.map(({ scenario }) => scenario)).toEqual(['bulk_create', 'bulk_create']);
  });

  it('validates every item and stores none when one fails', async () => {
    const before = rows();
    const answer = await bulk([PRODUCT, { name: 'x'.repeat(101), sku: 'NEW-2' }]);
    expect(answer.status).toBe(406);
    expect(Object.keys(answer.body.errors)).toEqual(['products.1.name', 'products.1.price']);
    // A model that only has rules for one record.
    const users = [{ name: 'A', email: 'a@example.test', password: 'x' }, { name: 'B' }];
    expect((await client.send('POST', '/rgc/users', { body: { users } })).status).toBe(406);
    expect(rows()).toBe(before);
    expect(client.adapter.calls.filter((call) => call.startsWith('insert'))).toEqual([]);
  });

  it('asks for the ability of a create, whatever the body', () => {
    const store = Object.getOwnPropertyDescriptor(RestController.prototype, 'store')?.value as object;
    for (const body of [PRODUCT, { products: [PRODUCT] }, [PRODUCT]]) {
      expect(requiredAbilities(store, { params: {}, query: {}, body } as never)).toEqual(['store']);
    }
  });

  it('applies the field rules of the caller to every item', async () => {
    const context = { ...SYSTEM_CONTEXT, internal: undefined, user: { role: 'Editor' }, userId: 2 } as unknown as RequestContext;
    const products = [
      { ...PRODUCT, stock: 3 },
      { ...PRODUCT, sku: 'NEW-2', internal_code: 'X' },
    ];
    const strict = new ResourceService(client.runtime, Products, { fieldWriteMode: 'strict' });
    await expect(strict.create({ products }, context)).rejects.toThrow('You are not allowed to modify: price');
    await expect(strict.create({ products: products.map(({ price: _price, ...item }) => item) }, context)).rejects.toThrow(
      'You are not allowed to modify: internal_code',
    );
    const before = rows();
    const silent = new ResourceService(client.runtime, Products, { fieldWriteMode: 'silent' });
    // `price` is dropped from both, and the column is required: the database refuses the batch.
    await expect(silent.create({ products }, context)).rejects.toThrow('price');
    expect(rows()).toBe(before);
  });

  it('keeps the size limit of the body', async () => {
    expect((await bulk([PRODUCT, { ...PRODUCT, description: 'x'.repeat(200_000) }])).status).toBe(413);
  });
});

describe('fields by role (D24)', () => {
  const caller = (role: string | null) =>
    ({ ...SYSTEM_CONTEXT, internal: undefined, user: role === null ? null : { role }, userId: 2 }) as unknown as RequestContext;
  /** What a caller may write of a price, a stock and a name. */
  const written = (service: ResourceService, role: string | null): string[] =>
    Object.keys(service.fillable({ name: 'x', price: '1.00', stock: 1 }, caller(role)));
  const runtime = (fieldWriteMode?: 'off' | 'strict') =>
    createCoreRuntime({ adapter: client.adapter, ...(fieldWriteMode ? { fieldWriteMode } : {}) });

  it('protects a model that declares the map, without any setting', () => {
    const service = new ResourceService(runtime(), Products);
    expect(written(service, 'Editor')).toEqual(['name', 'stock']);
    expect(written(service, 'Administrator')).toEqual(['name', 'price']);
    expect(written(service, null)).toEqual(['name']);
    expect(Object.keys(service.fillable({ name: 'x', price: '1.00' }, SYSTEM_CONTEXT))).toEqual(['name', 'price']);
  });

  it('is turned off or made strict only on purpose, the service first', () => {
    const all = ['name', 'price', 'stock'];
    expect(written(new ResourceService(runtime('off'), Products), null)).toEqual(all);
    expect(written(new ResourceService(runtime(), Products, { fieldWriteMode: 'off' }), null)).toEqual(all);
    expect(written(new ResourceService(runtime('off'), Products, { fieldWriteMode: 'silent' }), null)).toEqual(['name']);
    expect(() => written(new ResourceService(runtime('strict'), Products), null)).toThrow('not allowed to modify');
  });

  it('changes nothing for a model without the map', () => {
    const fieldAuthorizer = { deniedFields: () => ['name'] };
    const service = new ResourceService(createCoreRuntime({ adapter: client.adapter, fieldAuthorizer }), Tags);
    expect(service.fillable({ name: 'x' }, caller(null))).toEqual({ name: 'x' });
  });

  it('applies to validation, lists and relation routes alike', async () => {
    const guarded = await startClient({ fieldWriteMode: 'silent' });
    try {
      const seen = () => JSON.stringify(guarded.validator.seen.at(-1)?.payload);
      // The caller has no role: `price` is dropped, so the rule that requires it answers.
      for (const body of [PRODUCT, { products: [PRODUCT] }, { products: { 0: PRODUCT } }]) {
        const answer = await guarded.send('POST', '/catalog/products', { body });
        expect(answer.status).toBe(406);
        expect(seen()).toContain('NEW-1');
        expect(seen()).not.toContain('price');
      }
      const update = await guarded.send('PUT', '/catalog/products/1', { body: { id: 1, name: 'Renamed', price: '0.01' } });
      expect(update.status).toBe(200);
      const child = { ...PRODUCT, status: 'draft' };
      const related = '/catalog/categories/3/products';
      const moved = await guarded.send('PUT', `${related}/1`, { body: { id: 1, name: 'Child', price: '0.01', stock: 0 } });
      expect(moved.status).toBe(200);
      expect(seen()).not.toContain('price');
      // No price reaches the table, and it is required.
      expect((await guarded.send('POST', related, { body: child })).status).toBe(422);
      const stored = guarded.adapter.database.table('main', 'products').rows;
      expect(stored.find(({ id }) => id === 1)).toMatchObject({ name: 'Child', price: '1499.99', stock: 10 });
      expect(JSON.stringify(stored)).not.toContain('0.01');
    } finally {
      await guarded.app.close();
    }
  });
});

describe('limits of a read (D27)', () => {
  const path = (levels: number): string => Array.from({ length: levels }, () => 'parent').join('.');
  const cycle = ['parent', 'categories', 'parent', 'categories', 'parent', 'categories'].join('.');
  const TREE = '/catalog/categories';
  const READS: [string, string, Record<string, unknown>?][] = [
    ['list', TREE],
    ['first match', `${TREE}/one`],
    ['detail', `${TREE}/3`],
    ['tree', TREE, { hierarchy: true }],
    ['tree of a record', `${TREE}/3`, { hierarchy: { mode: 'with_descendants' } }],
    ['metrics', TREE, { with_aggregates: [{ relation: 'products', function: 'count', column: '*', as: 'n' }] }],
    ['relation list', `${TREE}/1/categories`],
    ['relation detail', `${TREE}/1/categories/2`],
    ['excel', `${TREE}/export-excel`],
    ['pdf', `${TREE}/export-pdf`],
    ['relation excel', `${TREE}/1/categories/export/excel`],
    ['relation pdf', `${TREE}/1/categories/export/pdf`],
  ];

  it.each(READS)('loads five levels, and refuses the sixth before any query: %s', async (_name, url, query = {}) => {
    const { calls } = client.adapter;
    const get = (relations: unknown) => client.send('GET', url, { query: { ...query, relations } });
    expect((await get([path(5)])).status).toBe(200);
    calls.length = 0;
    for (const relations of [[path(6)], ['parent', `${path(6)}:id,name`], path(6), { a: path(6) }, [cycle], [path(2000)]]) {
      const answer = await get(relations);
      expect(answer.status).toBe(400);
      expect(JSON.stringify(answer.body)).toContain('Maximum relation depth (5) exceeded.');
    }
    expect(calls).toEqual([]);
  });

  it('loads nothing for lists and objects nested in the list', async () => {
    const nested = [{ parent: { parent: [path(6)] } }, [path(6)], { relations: ['parent'] }];
    const answer = await client.send('GET', `${TREE}/3`, { query: { relations: nested } });
    expect(answer.status).toBe(200);
    expect(answer.body).not.toHaveProperty('parent');
  });

  const limited = (filtering: object) =>
    new ResourceService(createCoreRuntime({ adapter: client.adapter, config: { filtering } }), Categories);

  it('takes other limits, and refuses one that would never act', async () => {
    await expect(limited({ maxRelationDepth: 1 }).list({ relations: ['parent.parent'] })).rejects.toThrow('relation depth (1)');
    await expect(limited({ maxRelationDepth: 6 }).list({ relations: [path(6)] })).resolves.toHaveProperty('data');
    for (const filtering of [{ maxRelationDepth: Number.NaN }, { maxPageSize: 0 }, { maxPageSize: 1.5 }]) {
      expect(() => limited(filtering)).toThrow('filtering.max');
    }
  });

  it('has no page limit unless one is set', async () => {
    const all = (await limited({}).list()) as { data: unknown[] };
    const total = all.data.length;
    expect(await limited({}).list({ pagination: { pageSize: 100_000 } })).toMatchObject({ per_page: 100_000 });
    const exact = limited({ maxPageSize: total });
    expect(await exact.list()).toEqual(all);
    expect((await exact.exportTable({})).rows).toHaveLength(total);
    await expect(exact.list({ hierarchy: true })).resolves.toHaveProperty('data');
  });

  it('answers 400 over maxPageSize, never part of the rows', async () => {
    const service = limited({ maxPageSize: 2 });
    const { calls } = client.adapter;
    calls.length = 0;
    for (const pagination of [{ pageSize: 3 }, { pageSize: '3', infinity: true }]) {
      await expect(service.list({ pagination })).rejects.toThrow('pagination.pageSize: must not exceed 2.');
    }
    expect(calls).toEqual([]);
    for (const read of [
      () => service.list({ relations: ['parent'] }),
      () => service.list({ hierarchy: true }),
      () => service.exportTable({}),
    ]) {
      await expect(read()).rejects.toThrow('Maximum rows (2) exceeded. Use pagination or filters.');
    }
    // The model's own page size is brought down; filters make a list fit.
    expect(await service.list({ pagination: { page: 1 } })).toMatchObject({ per_page: 2 });
    expect(await service.list({ hierarchy: true, pagination: { page: 1 } })).toMatchObject({ per_page: 2 });
    expect(await service.list({ oper: ['id|in|1,2'] })).toHaveProperty('data.length', 2);
  });

  it('holds in relation endpoints too', async () => {
    const service = limited({ maxPageSize: 1 });
    const relations = new RelationService(service, { categories: {} });
    const [read, file] = [
      (params: object) => relations.list('categories', 1, params, SYSTEM_CONTEXT),
      () => relations.exportTable('categories', 1, {}, SYSTEM_CONTEXT),
    ];
    await expect(read({})).rejects.toThrow('Maximum rows (1) exceeded');
    await expect(file()).rejects.toThrow('Maximum rows (1) exceeded');
    await expect(read({ pagination: { pageSize: 2 } })).rejects.toThrow('must not exceed 1.');
    expect(await read({ pagination: { pageSize: 1 } })).toHaveProperty('data.length', 1);
  });
});

describe('agreed answers', () => {
  const tags = '/catalog/products/1/tags';

  it('ignores undeclared pivot columns and empty pivot updates (D17)', async () => {
    const stored = () => JSON.stringify(client.adapter.database.table('main', 'product_tags').rows);
    const before = stored();
    for (const body of [{ nope: 1 }, {}]) {
      const answer = await client.send('PUT', `${tags}/1/pivot`, { body });
      expect(answer).toMatchObject({ status: 200, body: { id: 1, product_tags: { position: 1 } } });
    }
    expect(stored()).toBe(before);
    expect((await client.send('POST', `${tags}/attach`, { body: { tag_id: 2, nope: 1 } })).status).toBe(200);
    expect(stored()).not.toContain('nope');
    expect((await client.send('GET', '/catalog/products/1/product_prices/1')).status).toBe(400);
  });

  it.each(['rating|wat|3', 'nope|=|1', '{"broken'])('answers 400 to the relation filter %s (D18)', async (oper) => {
    expect((await client.send('GET', '/catalog/products/1/reviews', { query: { oper: [oper] } })).status).toBe(400);
  });

  it('drops the cache whichever service wrote (D19)', async () => {
    const list = () => client.send('GET', '/rgc/cached/tags');
    expect((await list()).body.data).toHaveLength(5);
    await client.send('POST', '/catalog/tags', { body: { name: 'fresh' } });
    expect((await list()).body.data).toHaveLength(6);
    await client.send('PUT', '/catalog/tags/6', { body: { id: 6, name: 'renamed' } });
    expect((await list()).body.data[5].name).toBe('renamed');
  });

  it('reads right where Laravel does not (D21)', async () => {
    const related = await client.send('GET', '/catalog/products', { query: { select: ['name'], relations: ['category'], attr: { id: 1 } } });
    expect(related.body.data[0]).toMatchObject({ name: 'Laptop Pro', category: { name: 'Laptops' } });
    for (const pageSize of [0, -5]) {
      const page = await client.send('GET', '/catalog/products', { query: { pagination: { page: 1, pageSize } } });
      expect(page.body.per_page).toBeGreaterThan(1);
      expect(page.body.data.length).toBeGreaterThan(1);
    }
    const rows = client.adapter.database.table('main', 'categories').rows;
    for (const row of rows) if (row['id'] === 1) row['parent_id'] = 3;
    const tree = await client.send('GET', '/catalog/categories', { query: { hierarchy: true } });
    expect(tree.status).toBe(200);
    for (const { id } of rows as { id: number }[]) expect(JSON.stringify(tree.body)).toContain(`"id":${id},`);
  });

  it('exports 0, false and [] (D21)', async () => {
    const products = client.adapter.database.table('main', 'products').rows;
    Object.assign(products[0] ?? {}, { stock: 0, is_active: false, metadata: [] });
    const query = { select: ['stock', 'is_active', 'metadata'], attr: { id: 1 } };
    const file = await client.send('GET', '/catalog/products/export-excel', { query });
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(file.bytes as never);
    expect((workbook.worksheets[0]?.getRow(2).values as unknown[]).slice(1)).toEqual([0, false, '[]']);
  });

  it('refuses a list in a text column and a filter that is no date', async () => {
    const list = await client.send('POST', '/catalog/products', { body: { ...PRODUCT, name: ['a'] } });
    expect(list).toMatchObject({ status: 422, body: { error: { constraint: 'invalid_type', field: 'name' } } });
    expect((await client.send('POST', '/catalog/products', { body: { ...PRODUCT, metadata: ['a'] } })).status).toBe(200);
    for (const value of ['nonsense', '2024-02-30']) {
      const dates = await client.send('GET', '/catalog/products', { query: { oper: [`available_at|date|${value}`] } });
      expect(dates).toMatchObject({ status: 422, body: { error: { code: '22007' } } });
    }
  });
});

describe('unreadable input', () => {
  const raw = async (method: string, path: string, body?: string | Buffer, headers: Record<string, string> = {}) => {
    const response = await fetch(`${client.baseUrl}/admin${path}`, {
      method,
      headers: { authorization: 'Bearer user-1', 'content-type': 'application/json', ...headers },
      ...(body === undefined ? {} : { body: new Uint8Array(Buffer.from(body)) }),
    });
    return { status: response.status, body: (await response.json()) as Json };
  };
  const BROKEN: [string, string | Buffer][] = [
    ['malformed', '{"name":'],
    ['a number', '5'],
    ['a string', '"x"'],
    ['null', 'null'],
    ['invalid UTF-8', Buffer.from([0x7b, 0x22, 0x6e, 0x61, 0x6d, 0x65, 0x22, 0x3a, 0x22, 0xff, 0x22, 0x7d])],
  ];

  it.each(BROKEN)('answers 406 to a body that is %s', async (_name, body) => {
    const created = await raw('POST', '/catalog/tags', body);
    expect(created.status).toBe(406);
    expect(created.body.errors).toEqual({ name: ['The name field is required.'] });
    const updated = await raw('PUT', '/catalog/tags/1', body);
    expect(updated.body.errors).toEqual({ id: ['The id field is required.'] });
  });

  it.each(BROKEN)('never takes a body that is %s for an empty one', async (_name, body) => {
    const before = JSON.stringify(client.adapter.database.table('main', 'product_tags').rows);
    for (const [method, path] of [
      ['POST', '/catalog/products/1/tags/sync'],
      ['DELETE', '/catalog/products/1/tags/detach/bulk'],
      ['DELETE', '/catalog/products/delete-by-id'],
      ['POST', '/catalog/products/restore'],
      ['DELETE', '/catalog/products/force-delete'],
    ] as const) {
      expect((await raw(method, path, body)).status).toBe(406);
    }
    expect(JSON.stringify(client.adapter.database.table('main', 'product_tags').rows)).toBe(before);
    expect(client.adapter.calls.filter((call) => /insert|update|delete|attach|detach/i.test(call))).toEqual([]);
  });

  it('checks the credentials first and keeps the size limit', async () => {
    expect((await raw('POST', '/catalog/tags', '{', { authorization: '' })).status).toBe(401);
    expect((await raw('POST', '/catalog/tags', JSON.stringify({ name: 'x'.repeat(200_000) }))).status).toBe(413);
  });

  it.each([
    ['attr={"name":"%ff"}', 'The attr parameter is not valid JSON.'],
    ['eq={"name":"%C3%28"}', 'The attr parameter is not valid JSON.'],
    ['select=%80', 'The select parameter is not valid UTF-8.'],
    ['%ff=1', 'The query is not valid UTF-8.'],
  ])('answers 400 to the query %s', async (query, message) => {
    const answer = await raw('GET', `/catalog/tags?${query}`);
    expect(answer).toMatchObject({ status: 400, body: { error: { message } } });
  });

  it('accepts encoded UTF-8 and stray percent signs', async () => {
    expect((await raw('GET', '/catalog/tags?attr={"name":"caf%C3%A9 %F0%9F%8D%8B"}')).status).toBe(200);
    expect((await raw('GET', '/catalog/tags?x=100%&y=%zz')).status).toBe(200);
  });
});

describe('queries', () => {
  it('loads each relation once, whatever the number of rows', async () => {
    const relations = ['category', 'reviews.user', 'tags'];
    await client.send('GET', '/catalog/products', { query: { relations } });
    expect(client.adapter.calls).toHaveLength(6); // products, categories, reviews, users, links, tags
  });

  it('reports every call to the instrumentation hook', async () => {
    const events: string[] = [];
    const observed = await startClient({
      instrumentation: { onQuery: ({ operation, model, failed }) => events.push(`${operation} ${model} ${String(failed)}`) },
    });
    try {
      await observed.send('GET', '/catalog/reviews', { query: { relations: ['user'] } });
      expect(events).toEqual(['find Reviews false', 'find Users false']);
    } finally {
      await observed.close();
    }
  });

  it('serves the cache until a write commits', async () => {
    const list = () => client.send('GET', '/rgc/cached/tags');
    await list();
    client.adapter.calls.length = 0;
    expect((await list()).body.data).toHaveLength(5);
    expect(client.adapter.calls).toEqual([]);
    await client.send('POST', '/rgc/cached/tags', { body: { name: 'new' } }); // duplicated: rolled back
    client.adapter.calls.length = 0;
    await list();
    expect(client.adapter.calls).toEqual([]);
    await client.send('POST', '/rgc/cached/tags', { body: { name: 'fresh' } });
    expect((await list()).body.data).toHaveLength(6);
  });
});

describe('abilities', () => {
  class Controller extends RestController {}
  const handler = (name: string): object => Object.getOwnPropertyDescriptor(RestController.prototype, name)?.value as object;

  it('declares one per operation', () => {
    expect(listAbilities(Controller, ['product_tags'])).toEqual(
      expect.arrayContaining(['product-tags.add', 'product-tags.delete', 'product-tags.manage', 'product-tags.update']),
    );
    const undeclared = Object.getOwnPropertyNames(RestController.prototype).filter(
      (name) => Reflect.getMetadata('path', handler(name)) !== undefined && !Reflect.hasMetadata('rest:endpoint', handler(name)),
    );
    expect(undeclared).toEqual([]);
  });

  it('asks for manage when the attach mode also removes links', () => {
    const needed = (mode?: string) =>
      requiredAbilities(handler('attach'), { params: { relation: 'tags' }, query: mode ? { _scenario: mode } : {} });
    expect(needed()).toContain('tags.add');
    expect(needed('sync')).toEqual(['tags.manage']);
  });
});
