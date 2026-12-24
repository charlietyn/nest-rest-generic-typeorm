import 'reflect-metadata';
import type { DataSource, Repository } from 'typeorm';
import { BaseService, DEFAULT_CONFIG } from '../src';
import type { Row } from '../src';
import { Category } from '../src/example/category.entity';
import { Product } from '../src/example/product.entity';
import { openSqlite } from './support/sqlite';

class ProductSvc extends BaseService<Product> {}
class CategorySvc extends BaseService<Category> {}

describe('BaseService without the module', () => {
  let ds: DataSource;
  let productRepo: Repository<Product>;
  let products: ProductSvc;
  let categories: CategorySvc;
  const names = async (params: object): Promise<unknown[]> => {
    const { data } = (await products.list(params)) as { data: Row[] };
    return data.map((row) => row['name']);
  };

  beforeEach(async () => {
    ds = await openSqlite([Product, Category]);
    productRepo = ds.getRepository(Product);
    products = new ProductSvc(productRepo, DEFAULT_CONFIG);
    categories = new CategorySvc(ds.getRepository(Category), DEFAULT_CONFIG);
    await ds.getRepository(Category).save([
      { id: 1, name: 'Electronics', parent_id: null },
      { id: 2, name: 'Phones', parent_id: 1 },
      { id: 3, name: 'Laptops', parent_id: 1 },
      { id: 4, name: 'Garden', parent_id: null },
    ]);
    await productRepo.save([
      { name: 'iPhone', price: 999, status: 'active', category_id: 2 },
      { name: 'Pixel', price: 799, status: 'active', category_id: 2 },
      { name: 'Cheap Phone', price: 49, status: 'inactive', category_id: 2 },
      { name: 'Hose', price: 20, status: 'active', category_id: 4 },
    ]);
  });
  afterEach(() => ds.destroy());

  it.each([
    ['both bounds of a range on one column', { oper: { and: ['price|>=|100', 'price|<=|800'] } }, ['Pixel']],
    ['three conditions on one column', { oper: { and: ['price|>|10', 'price|<|900', 'price|!=|799'] } }, ['Cheap Phone', 'Hose']],
    ['or', { oper: { or: ['name|=|iPhone', 'name|=|Pixel'] } }, ['iPhone', 'Pixel']],
    ['in', { oper: { and: ['status|in|active,archived'] } }, ['iPhone', 'Pixel', 'Hose']],
    ['or inside and', { oper: { and: ['status|=|active', { or: ['price|<|100', 'price|>|900'] }] } }, ['iPhone', 'Hose']],
    ['attr with oper', { attr: { status: 'active' }, oper: { and: ['price|<|100'] } }, ['Hose']],
    ['a relation', { oper: { category: { and: ['name|=|Phones'] } } }, ['iPhone', 'Pixel', 'Cheap Phone']],
    ['a nested relation', { oper: { category: { parent: { and: ['name|=|Electronics'] } } } }, ['iPhone', 'Pixel', 'Cheap Phone']],
  ])('filters by %s', async (_name, params, expected) => {
    expect(await names({ ...params, orderby: [{ id: 'asc' }] })).toEqual(expected);
  });

  it('orders, by its own columns or a relation', async () => {
    expect(await names({ orderby: [{ price: 'desc' }] })).toEqual(['iPhone', 'Pixel', 'Cheap Phone', 'Hose']);
    expect((await names({ orderby: [{ 'category.name': 'asc' }] }))[0]).toBe('Hose');
  });

  it('refuses relations missing from RELATIONS', async () => {
    await expect(products.list({ oper: { supplier: { and: ['name|=|x'] } } })).rejects.toMatchObject({ status: 400 });
    await expect(products.list({ orderby: [{ 'supplier.secret': 'desc' }] })).rejects.toMatchObject({ status: 400 });
  });

  it('loads relations and pages', async () => {
    const page = await products.list({ relations: ['category'], pagination: { page: 1, pageSize: 3 }, orderby: [{ id: 'asc' }] });
    expect(page).toMatchObject({ total: 4, last_page: 2, data: [{ name: 'iPhone', category: { name: 'Phones' } }, {}, {}] });
  });

  it('creates one or many, updates and deletes', async () => {
    expect(await products.create({ name: 'Watch', price: 399 })).toMatchObject({ success: true, model: { id: 5, name: 'Watch' } });
    const many = await products.create({ product: [{ name: 'A', price: 1 }, { name: 'B', price: 2 }] });
    expect(many).toMatchObject({ success: true, 0: { model: { id: 6 } }, 1: { model: { id: 7 } } });
    expect(await products.update(5, { price: 20 })).toMatchObject({ success: true, model: { price: 20 } });
    expect(await products.destroy(5)).toMatchObject({ success: true });
    expect(await productRepo.countBy({ id: 5 })).toBe(0);
  });

  it('writes nothing when one record of a list fails', async () => {
    await expect(products.create({ product: [{ name: 'A', price: 1 }, { price: 2 }] })).rejects.toThrow();
    expect(await productRepo.count()).toBe(4);
  });

  it('builds the tree of HIERARCHY_FIELD_ID', async () => {
    const tree = await categories.list({ hierarchy: { filter_mode: 'with_descendants', children_key: 'children' }, attr: { name: 'Electronics' } });
    expect(tree).toMatchObject({ data: [{ name: 'Electronics', children: [{ name: 'Phones' }, { name: 'Laptops' }] }] });
  });

  it('is stricter than SQLite with keys: another record is never reached', async () => {
    await expect(products.destroy('1abc')).rejects.toThrow('Invalid value');
    expect(await productRepo.count()).toBe(4);
  });
});
