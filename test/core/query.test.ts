import { normalizeAggregates } from '../../src/core/aggregate-spec.js';
import { selectColumns } from '../../src/core/column-guard.js';
import { DEFAULT_CORE_CONFIG } from '../../src/core/config.js';
import { buildTree, parseListHierarchy } from '../../src/core/hierarchy.js';
import { decodeJson, parseSelect, toBoolean } from '../../src/core/json-parameter.js';
import type { ModelRef } from '../../src/core/metadata.js';
import { parseOrderBy, withTieBreaker } from '../../src/core/order-by.js';
import { parsePagination } from '../../src/core/pagination.js';
import { expandBrackets, readParams, resolveBulkIds } from '../../src/core/read-params.js';
import { keyText, parseKey, recordsWith, uniqueRecordKeys } from '../../src/core/record-key.js';
import { buildLoadTree } from '../../src/core/relation-loader.js';
import { parseRelations } from '../../src/core/relation-paths.js';
import { Categories, createCatalogAdapter, ProductPrices, Products, Reviews, Users } from './support/catalog.js';

const adapter = createCatalogAdapter();
const model = (ref: ModelRef) => adapter.metadata.describe(ref);
const { filtering } = DEFAULT_CORE_CONFIG;
const badRequest = (message: string): Error => expect.objectContaining({ status: 400, message }) as Error;

describe('request parameters', () => {
  it('merges eq into attr, attr winning', () => {
    const params = readParams({ eq: '{"a":1,"b":1}', attr: '{"b":2}' }, undefined, DEFAULT_CORE_CONFIG);
    expect(params.attr).toEqual({ a: 1, b: 2 });
  });

  it('lets the body win over the query', () => {
    expect(readParams({ select: 'id' }, { select: ['name'] }, DEFAULT_CORE_CONFIG).select).toEqual(['name']);
  });

  it('names the malformed parameter', () => {
    expect(() => decodeJson('{x', 'orderby')).toThrow(badRequest('The orderby parameter is not valid JSON.'));
    expect(decodeJson('{x', 'orderby', false)).toBe('{x');
    expect(() => readParams({ attr: '[' }, undefined, DEFAULT_CORE_CONFIG)).toThrow(
      badRequest('The attr parameter is not valid JSON.'),
    );
  });

  it.each([
    ['["id","code"]', ['id', 'code']],
    ['id, code ', ['id', 'code']],
    ['id', ['id']],
    [['id', 'code'], ['id', 'code']],
    [null, ['*']],
    ['', ['*']],
    [[], ['*']],
    ['*', ['*']],
    ['5', ['5']],
    ['"id"', ['id']],
  ])('select %j', (value, expected) => {
    expect(parseSelect(value)).toEqual(expected);
  });

  it('reads booleans and PHP brackets', () => {
    expect(['1', 'true', 'on', '0', 'false', 'maybe'].map(toBoolean)).toEqual([true, true, true, false, false, undefined]);
    expect(expandBrackets({ 'attr[a]': '1', 'columns[]': ['x', 'y'], 'x[__proto__]': '1' })).toEqual({
      attr: { a: '1' },
      columns: ['x', 'y'],
      'x[__proto__]': '1',
    });
  });

  it('finds bulk ids in every accepted form', () => {
    expect(resolveBulkIds([1, 2], [])).toEqual([1, 2]);
    expect(resolveBulkIds({ ids: [1] }, [])).toEqual([1]);
    expect(resolveBulkIds({ products: [3] }, ['products'])).toEqual([3]);
    expect(resolveBulkIds({ 0: 4, 1: 5 }, [])).toEqual([4, 5]);
    expect(resolveBulkIds(undefined, [])).toEqual([]);
  });
});

describe('record keys', () => {
  const prices = model(ProductPrices);

  it('reads a single key', () => {
    expect(parseKey(model(Products), '7')).toEqual({ id: 7 });
    expect(parseKey(model(Products), { id: '7' })).toEqual({ id: 7 });
    expect(() => parseKey(model(Products), null)).toThrow('The record id must be a string or a number.');
  });

  it('reads a composite key as text, object or JSON', () => {
    const key = { product_id: 1, currency: 'EUR' };
    for (const id of ['1,EUR', { currency: 'EUR', product_id: '1' }, JSON.stringify(key)]) {
      expect(parseKey(prices, id)).toEqual(key);
    }
    expect(keyText(prices, key)).toBe('1,EUR');
    const awkward = { product_id: 1, currency: 'a,b' };
    expect(parseKey(prices, keyText(prices, awkward))).toEqual(awkward);
  });

  it.each(['1', '1,', '1,EUR,x', { product_id: 1 }, { product_id: 1, currency: null }, '{"product_id":1}'])(
    'refuses the incomplete composite key %j',
    (id) => {
      expect(() => parseKey(prices, id)).toThrow(
        'ProductPrices has a composite key: address a record by all of its columns (product_id,currency).',
      );
    },
  );

  it('filters by whole keys', () => {
    const keys = uniqueRecordKeys(prices, [parseKey(prices, '1,EUR'), parseKey(prices, '1,EUR'), parseKey(prices, '2,USD')]);
    expect(keys).toHaveLength(2);
    expect(recordsWith(prices, keys)).toMatchObject({ kind: 'group', boolean: 'or', children: [{ boolean: 'and' }, {}] });
    expect(recordsWith(prices, [])).toEqual({ kind: 'constant', value: false });
  });
});

describe('columns and relations', () => {
  it('drops hidden columns from a projection and refuses unknown ones', () => {
    const names = (select: string[]): string[] => selectColumns(model(Users), select).map(({ as }) => as);
    expect(names(['id', 'password', 'PASSWORD', 'password as leak'])).toEqual(['id']);
    expect(names(['password'])).toEqual(names(['*']));
    expect(() => names(['nope'])).toThrow(badRequest("Column 'nope' does not exist on users."));
    expect(() => names(['name as password'])).toThrow("select: 'password' is not a valid alias.");
  });

  it('accepts only declared relations', () => {
    const load = (path: string) =>
      buildLoadTree(model(Reviews), parseRelations([path], model(Reviews), filtering), filtering);
    expect(load('user:id,name').get('user')?.columns).toMatchObject([{ column: 'id' }, { column: 'name' }]);
    expect(load('user:password').get('user')?.columns).toMatchObject([{ column: 'id' }]);
    for (const path of ['truncate', 'constructor', '__proto__', 'user.truncate', 'user.delete:id']) {
      expect(() => load(path)).toThrow(expect.objectContaining({ status: 400 }) as Error);
    }
  });
});

describe('orderby', () => {
  const order = (orderby: unknown, ref: ModelRef = Reviews) => parseOrderBy(model(ref), orderby, filtering);

  it('orders by own columns and by relations', () => {
    expect(order('[{"rating":"desc"},{"product.category.name":"asc"}]')).toMatchObject([
      { kind: 'column', column: 'rating', direction: 'desc' },
      { kind: 'relation', column: 'name', direction: 'asc', hops: [{}, {}] },
    ]);
    expect(order([{ rating: 'sideways' }])).toMatchObject([{ direction: 'asc' }]);
  });

  it('ends with the key', () => {
    const terms = withTieBreaker(model(ProductPrices), order([{ currency: 'desc' }], ProductPrices));
    expect(terms).toMatchObject([{ column: 'currency' }, { column: 'product_id', direction: 'desc' }]);
  });

  it.each([
    [{ 'user.password': 'asc' }, "Column 'password' of Users cannot be used to sort."],
    [{ 'nope.name': 'asc' }, "Column 'nope.name' does not exist on reviews."],
    [{ 'reviews.truncate': 'asc' }, "Column 'truncate' does not exist on reviews."],
    [{ 'product.truncate.id': 'asc' }, 'truncate'],
    [{ 'rating); drop table reviews; --': 'asc' }, 'does not exist on reviews.'],
    [{ 'product.a.b.c.d.e.id': 'asc' }, 'Maximum orderby relation depth (5) exceeded.'],
  ])('refuses %j', (entry, message) => {
    expect(() => order([entry])).toThrow(expect.objectContaining({ status: 400 }) as Error);
    expect(() => order([entry])).toThrow(message);
  });
});

describe('pagination', () => {
  const parse = (value: unknown) => parsePagination(value, 15, filtering);

  it('reads page, size aliases and cursor mode', () => {
    expect(parse('{"page":2,"pageSize":1}')).toMatchObject({ mode: 'page', page: 2, size: 1 });
    expect(parse({ page: 1, pagesize: 2 })).toMatchObject({ mode: 'page', size: 2 });
    expect(parse({ infinity: true, pageSize: 2 })).toMatchObject({ mode: 'cursor', size: 2 });
    expect(parse(null)).toBeNull();
    expect(() => parse('{')).toThrow('The pagination parameter is not valid JSON.');
  });
});

describe('aggregates', () => {
  const count = { function: 'count', column: '*', as: 'n' };
  const check = (params: Record<string, unknown>) => normalizeAggregates(params, DEFAULT_CORE_CONFIG);

  it('decodes a valid request', () => {
    expect(check({ aggregate: '[{"function":"SUM","column":"price","as":"total"}]' })['aggregate']).toEqual([
      { function: 'sum', column: 'price', as: 'total' },
    ]);
  });

  it.each([
    [{ aggregate: [] }, 'aggregate: must be a non-empty list.'],
    [{ aggregate: '{' }, 'aggregate: contains invalid JSON.'],
    [{ aggregate: [count], with_aggregates: [count] }, 'aggregate: cannot be combined with with_aggregates.'],
    [{ aggregate: [count], groupby: 'x' }, 'groupby: is not supported with aggregations.'],
    [{ aggregate: [count, count] }, 'aggregate.1.as: must be unique, non-reserved and at most 63 characters.'],
    [{ aggregate: [{ ...count, as: 'laravel_x' }] }, 'aggregate.0.as: must be unique, non-reserved and at most 63 characters.'],
    [{ aggregate: [{ ...count, function: 'median' }] }, 'aggregate.0.function: is not supported.'],
    [{ aggregate: [{ ...count, column: 'a);--' }] }, 'aggregate.0.column: must be a simple identifier.'],
    [{ aggregate: [{ ...count, extra: 1 }] }, 'aggregate.0: must be an object containing only supported options.'],
    [{ aggregate: [count], relations: ['x'] }, 'relations: cannot be combined with aggregate.'],
    [{ aggregate: [count], hierarchy: true }, 'hierarchy: cannot be combined with aggregations.'],
    [{ aggregate: [count], attr: { a: [{ b: 1 }] } }, 'attr.a: requires scalar values.'],
    [{ aggregate: Array.from({ length: 11 }, (_, i) => ({ ...count, as: `n${i}` })) }, 'aggregate: exceeds the maximum number of metrics.'],
    [{ with_aggregates: [count] }, 'with_aggregates.0.relation: must be a simple identifier.'],
  ])('refuses %#', (params, message) => {
    expect(() => check(params)).toThrow(badRequest(message));
  });
});

describe('hierarchy', () => {
  const nodes = [
    [1, null],
    [2, 1],
    [3, 2],
    [4, null],
  ].map(([id, parent]) => ({ id, parent, data: { id } }));

  it('builds a tree under the requested key', () => {
    const options = { childrenKey: 'nodes', maxDepth: null, includeEmptyChildren: false };
    expect(buildTree(nodes, options)).toEqual([{ id: 1, nodes: [{ id: 2, nodes: [{ id: 3 }] }] }, { id: 4 }]);
  });

  it('ends on cycles without losing nodes', () => {
    const options = { childrenKey: 'children', maxDepth: null, includeEmptyChildren: false };
    const cycle = [
      { id: 1, parent: 2, data: { id: 1 } },
      { id: 2, parent: 1, data: { id: 2 } },
    ];
    expect(JSON.stringify(buildTree(cycle, options))).toContain('"id":2');
    const between = [...cycle, { id: 3, parent: null, data: { id: 3 } }];
    expect(buildTree(between, options).map(({ id }) => id)).toEqual([1, 3]);
  });

  it('refuses unknown modes', () => {
    expect(() => parseListHierarchy({ filter_mode: 'nope' })).toThrow("Invalid hierarchy filter_mode 'nope'");
    expect(model(Categories).hierarchyField).toBe('parent_id');
  });
});
