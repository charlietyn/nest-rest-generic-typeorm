import 'reflect-metadata';
import type { DataSource } from 'typeorm';
import { BaseService, DEFAULT_CONFIG, SYSTEM_CONTEXT } from '../src';
import type { ExportData, ReadParams, RequestContext } from '../src';
import { Category } from '../src/example/category.entity';
import { Product } from '../src/example/product.entity';
import { openSqlite } from './support/sqlite';

/** Overrides the hook the way generated services do, without passing the request on. */
class Exporting extends BaseService<Product> {
  readonly callers: unknown[] = [];

  override async exportData(params: ReadParams): Promise<ExportData> {
    const { data, columns } = await super.exportData(params);
    return { data: data.map((row) => ({ ...row, name: String(row['name']).toUpperCase() })), columns: columns.filter((name) => name !== 'price') };
  }

  override list(params?: ReadParams, request?: RequestContext) {
    this.callers.push(request?.userId);
    return super.list(params, request);
  }
}

describe('exports', () => {
  let ds: DataSource;
  let products: Exporting;

  beforeAll(async () => {
    ds = await openSqlite([Product, Category]);
    products = new Exporting(ds.getRepository(Product), DEFAULT_CONFIG);
    await ds.getRepository(Product).save([{ name: 'iPhone', price: 999 }, { name: 'Pixel', price: 799 }]);
  });
  afterAll(() => ds.destroy());

  const params = { select: ['id', 'name', 'price'] };

  it('uses the exportData hook and keeps the caller', async () => {
    const caller = { ...SYSTEM_CONTEXT, user: { id: 7 }, userId: 7 };
    expect(await products.exportTable(params, caller)).toMatchObject({ columns: ['id', 'name'], rows: [{ name: 'IPHONE' }, { name: 'PIXEL' }] });
    expect(products.callers).toEqual([7]);
  });

  it('renders xlsx and pdf', async () => {
    const table = await products.exportTable(params);
    const { exporter } = products.runtime;
    expect((await exporter.xlsx(table)).subarray(0, 2).toString('latin1')).toBe('PK');
    expect((await exporter.pdf(table)).subarray(0, 5).toString('latin1')).toBe('%PDF-');
  }, 30_000);
});
