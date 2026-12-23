import { registerModelOptions } from '../../src/core/model-options.js';
import { ResourceService } from '../../src/core/resource-service.js';
import { RelationService } from '../../src/core/relation-service.js';
import { SYSTEM_CONTEXT } from '../../src/core/request-context.js';
import { createCoreRuntime } from '../../src/core/runtime.js';
import type { CoreConfigInput } from '../../src/core/config.js';
import type { Row } from '../../src/core/values.js';
import { MemoryAdapter } from './support/memory-adapter.js';

class Product {}
class Note {}
class Label {}

const relation = { localKey: 'id', foreignKey: 'id' };
registerModelOptions(Product, {
  relations: ['notes', 'labels'],
  aggregates: { '*': ['count'] },
  crossConnectionRelations: {
    notes: { kind: 'hasMany', target: () => Note, localKey: 'id', foreignKey: 'product_id' },
    labels: {
      ...relation,
      kind: 'belongsToMany',
      target: () => Label,
      pivot: { table: 'product_labels', connection: 'main', parentKey: 'product_id', relatedKey: 'label_id', columns: ['rank'] },
    },
  },
});
registerModelOptions(Note, {
  relations: ['product'],
  crossConnectionRelations: { product: { ...relation, kind: 'belongsTo', target: () => Product, localKey: 'product_id' } },
});

const columns = (...names: string[]) =>
  names.map((name) => ({ name, type: name === 'name' || name === 'text' ? 'string' : 'integer', nullable: true }) as const);

function setup(config: CoreConfigInput = {}, maxParameters?: number) {
  const table = (ref: object, name: string, connection: string, ...names: string[]) =>
    ({ ref, name, table: `${name.toLowerCase()}s`, connection, primaryKey: ['id'], columns: columns('id', ...names), relations: {} }) as const;
  const adapter = new MemoryAdapter(
    [table(Product, 'Product', 'main', 'name'), table(Note, 'Note', 'aux', 'product_id', 'text'), table(Label, 'Label', 'aux', 'name')],
    { main: { dialect: 'postgres', ...(maxParameters ? { maxParameters } : {}) }, aux: { dialect: 'mysql' } },
  );
  const product = (id: number): Row => ({ id, name: `p${id}` });
  adapter.seed('main', 'products', [1, 2, 3, 4, 5, 6].map(product));
  adapter.seed('aux', 'notes', [
    { id: 1, product_id: 1, text: 'a' },
    { id: 2, product_id: 1, text: 'b' },
    { id: 3, product_id: 3, text: 'a' },
    { id: 4, product_id: 5, text: 'a' },
  ]);
  adapter.seed('aux', 'labels', [
    { id: 1, name: 'red' },
    { id: 2, name: 'blue' },
  ]);
  adapter.seed('main', 'product_labels', [
    { product_id: 1, label_id: 1, rank: 1 },
    { product_id: 2, label_id: 1, rank: 2 },
    { product_id: 2, label_id: 2, rank: 3 },
  ]);
  const runtime = createCoreRuntime({ adapter, config });
  const products = new ResourceService(runtime, Product);
  return { adapter, products, notes: new ResourceService(runtime, Note) };
}

const ids = (page: Row): unknown[] => (page['data'] as Row[]).map((row) => row['id']);

describe('relations across connections', () => {
  it('loads them with one query per relation', async () => {
    const { adapter, products } = setup();
    const { data } = await products.list({ relations: ['notes', 'labels'] });
    expect(adapter.calls).toHaveLength(4);
    expect((data as Row[])[1]).toEqual({
      id: 2,
      name: 'p2',
      notes: [],
      labels: [
        { id: 1, name: 'red', pivot: { product_id: 2, label_id: 1, rank: 2 } },
        { id: 2, name: 'blue', pivot: { product_id: 2, label_id: 2, rank: 3 } },
      ],
    });
  });

  it('splits the keys in batches', async () => {
    const { adapter, products } = setup({ relations: { batchSize: 2 } });
    await products.list({ relations: ['notes'] });
    expect(adapter.calls).toHaveLength(4);
  });

  it('filters before counting and paging', async () => {
    const { products } = setup();
    const page = await products.list({ oper: { notes: { and: ['text|=|a'] } }, pagination: { page: 2, pageSize: 2 } });
    expect(page).toMatchObject({ total: 3, last_page: 2 });
    expect(ids(page)).toEqual([5]);
    expect(ids(await products.list({ oper: { labels: { and: ['name|=|red'] } } }))).toEqual([1, 2]);
    expect(ids(await products.list({ oper: { or: ['id|=|6', 'notes.text|=|b'] } }))).toEqual([1, 6]);
    expect(ids(await products.list({ oper: { labels: { and: ['name|=|green'] } } }))).toEqual([]);
  });

  it('filters through two connections and back', async () => {
    const { notes } = setup();
    expect(ids(await notes.list({ oper: { product: { labels: { and: ['name|=|red'] } } } }))).toEqual([1, 2]);
  });

  it('fails, never truncates, past the limit', async () => {
    const oper = { notes: { and: ['text|=|a'] } };
    const refused = { status: 400, message: expect.stringContaining('matches more than') as string };
    await expect(setup({ crossConnection: { maxKeys: 2 } }).products.list({ oper })).rejects.toMatchObject(refused);
    await expect(setup({}, 4).products.list({ oper })).rejects.toMatchObject(refused);
    await expect(setup({ crossConnection: { maxKeys: 0 } }).products.list({ oper })).rejects.toMatchObject({ status: 400 });
    expect(ids(await setup({ crossConnection: { maxKeys: 3 } }).products.list({ oper }))).toEqual([1, 3, 5]);
  });

  it('refuses what a database could not do on its own', async () => {
    const { products } = setup();
    await expect(products.list({ orderby: [{ 'notes.text': 'asc' }] })).rejects.toMatchObject({ status: 400 });
    const with_aggregates = [{ relation: 'notes', function: 'count', column: '*', as: 'n' }];
    await expect(products.list({ with_aggregates })).rejects.toMatchObject({ status: 400 });
  });

  it('writes on the connection of each table and checks ids no foreign key can', async () => {
    const { adapter, products } = setup();
    const relations = new RelationService(products, { notes: {}, labels: {} }, 'Test');
    adapter.calls.length = 0;
    await relations.create('notes', 1, { text: 'x' }, false, SYSTEM_CONTEXT);
    expect(adapter.calls).toEqual(expect.arrayContaining(['begin aux', 'commit aux']));
    expect(adapter.calls).not.toContain('begin main');
    await expect(relations.attach('labels', 1, [2, 9], 'bulk', SYSTEM_CONTEXT)).rejects.toMatchObject({
      status: 400,
      message: 'The following IDs do not exist: 9',
    });
    expect(await relations.attach('labels', 1, [2], 'bulk', SYSTEM_CONTEXT)).toEqual({ attached: [2] });
  });
});
