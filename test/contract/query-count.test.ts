import type { DataSource } from 'typeorm';
import { CrossConnectionRelation, LoadedRecord, RestModel, serializeRecord } from '../../src/core/index';
import type { Row } from '../../src/core/index';
import { AuditNotes, Products } from '../core/support/catalog';
import { insertStatement } from './support/database';
import { startDatabaseClient } from './support/client';
import type { DatabaseClient } from './support/client';

// Counts what TypeORM really sends to the driver, for growing pages.

const SIZES = [1, 10, 100, 1000];
let client: DatabaseClient;
const table: Record<string, number[]> = {};

const range = (count: number): number[] => Array.from({ length: count }, (_value, index) => index + 1);

async function fill(dataSource: DataSource, name: string, rows: Row[]): Promise<void> {
  for (let start = 0; start < rows.length; start += 200) {
    await dataSource.query(insertStatement(name, rows.slice(start, start + 200), client.dialect));
  }
}

CrossConnectionRelation({ kind: 'hasMany', target: () => AuditNotes, localKey: 'id', foreignKey: 'product_id' })(
  Products.prototype,
  'auditNotes',
);
RestModel({ relations: ['category', 'productPrices', 'reviews', 'tags', 'auditNotes'] })(Products);

beforeAll(async () => {
  client = await startDatabaseClient('_count');
  await client.reset();
  const { main, aux } = client;
  const first = 1000;
  await fill(main, 'products', range(1000).map((n) => ({ id: first + n, category_id: 3 + (n % 2), sku: `Q-${n}`, name: `Q ${n}`, price: '1.00', status: 'active' })));
  await fill(main, 'product_prices', range(1000).map((n) => ({ product_id: first + n, currency: 'EUR', amount: '1.00' })));
  await fill(main, 'reviews', range(1000).map((n) => ({ id: first + n, product_id: first + n, user_id: 1 + (n % 3), rating: 5 })));
  await fill(main, 'product_tags', range(1000).flatMap((n) => [1, 2, 3].map((tag) => ({ product_id: first + n, tag_id: tag, position: tag }))));
  await fill(aux, 'audit_notes', range(1000).map((n) => ({ id: first + n, product_id: first + n, code: `Q-${n}`, message: 'x', severity: 1 })));
});
afterAll(async () => {
  // Straight to the terminal: Jest drops what it buffers after the last test.
  process.stderr.write(`Statements on ${client.dialect} for ${SIZES.join('/')} rows\n${Object.entries(table).map(([name, counts]) => `${name}: ${counts.join(' / ')}`).join('\n')}\n`);
  await client.close();
});

const OWN = { attr: { status: 'active' }, oper: { and: ['sku|like|Q-%'] }, orderby: [{ id: 'asc' }] };
const READS: [string, Record<string, unknown>][] = [
  ['plain list', {}],
  ['belongs-to', { relations: ['category'] }],
  ['three levels', { relations: ['category.parent', 'reviews.user', 'productPrices'] }],
  ['pivot', { relations: ['tags'] }],
  ['everything', { relations: ['category.parent', 'reviews.user', 'productPrices', 'tags'] }],
  ['another connection', { relations: ['auditNotes'] }],
  ['filter on another connection', { oper: { and: ['sku|like|Q-%'], auditNotes: { and: ['severity|=|1'] } } }],
  ['metrics', { with_aggregates: [{ relation: 'reviews', function: 'count', column: '*', as: 'n' }] }],
];

describe('statements per request', () => {
  it.each(READS)('do not grow with the rows: %s', async (name, params) => {
    const counts: number[] = [];
    for (const pageSize of SIZES) {
      const query = { ...OWN, ...params, pagination: { page: 1, pageSize } };
      const { result, statements } = await client.log.of(() => client.send('GET', '/catalog/products', { query }));
      expect(result.status).toBe(200);
      expect(result.body.data).toHaveLength(pageSize);
      if ('relations' in params && JSON.stringify(params).includes('tags')) expect(result.body.data[0].tags).toHaveLength(3);
      counts.push(statements.length);
    }
    table[name] = counts;
    const [one = 0, ten, hundred, thousand = 0] = counts;
    expect([ten, hundred]).toEqual([one, one]);
    // Keys travel in batches of 500: a second batch at most.
    expect(thousand).toBeLessThanOrEqual(one * 2);
  });

  it('are none while serialising', async () => {
    const model = client.adapter.metadata.describe(Products);
    const rows = await client.adapter.reads.find({ model, columns: model.columns.map(({ name }) => ({ column: name, as: name })), where: null, order: [], limit: 100 });
    const { statements } = await client.log.of(async () => {
      expect(JSON.stringify(rows.map((row) => serializeRecord(new LoadedRecord(model, row, null))))).toContain('sku');
    });
    expect(statements).toEqual([]);
  });
});
