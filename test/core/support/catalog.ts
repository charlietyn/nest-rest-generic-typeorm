import type { ColumnDefinition, ColumnType } from '../../../src/core/metadata.js';
import { RestModel } from '../../../src/core/model-options.js';
import type { AggregateFunction, AggregatePermissions, ModelRef } from '../../../src/core/metadata.js';
import type { ModelSource } from '../../../src/core/model-options.js';
import type { Row } from '../../../src/core/values.js';
import seed from './catalog-seed.json';
import type { ModelRules } from './laravel-rules.js';
import { MemoryAdapter } from './memory-adapter.js';
import type { MemoryModel } from './memory-adapter.js';
import type { TableConstraints } from './memory-database.js';

// The domain of the contract (contract/schema.sql): two connections, soft delete, a tree, a
// composite key and two pivots.

const TIMESTAMPS = ['created_at', 'updated_at'] as const;
const NUMERIC: readonly AggregateFunction[] = ['count', 'min', 'max', 'sum', 'avg'];
const ORDERED: readonly AggregateFunction[] = ['count', 'min', 'max'];

/** The generator's policy: totals on quantities, bounds on keys and dates, counts on the rest. */
function aggregates(columns: Readonly<Record<string, readonly AggregateFunction[] | null>>): AggregatePermissions {
  const permissions = Object.entries(columns).map(([name, functions]) => [name, functions ?? ['count']] as const);
  return { '*': ['count'], ...Object.fromEntries(permissions), created_at: ORDERED, updated_at: ORDERED };
}

/** The class path Laravel quotes in its 404. */
const laravelName = (model: string): string => `Modules\\Core\\Models\\${model}`;

@RestModel({
  qualifiedName: laravelName('Users'),
  relations: ['userProfiles', 'reviews', 'skills'],
  hidden: ['password', ...TIMESTAMPS],
  defaults: { is_active: true },
  aggregates: aggregates({ id: ORDERED, name: null, email: null, is_active: null }),
})
export class Users {}

@RestModel({ qualifiedName: laravelName('UserProfiles'), relations: ['user'], hidden: TIMESTAMPS })
export class UserProfiles {}

@RestModel({
  qualifiedName: laravelName('Skills'),
  relations: [],
  hidden: TIMESTAMPS,
  aggregates: aggregates({ id: ORDERED, name: null, category: null }),
})
export class Skills {}

@RestModel({
  qualifiedName: laravelName('Categories'),
  relations: ['parent', 'categories', 'products'],
  hidden: TIMESTAMPS,
  hierarchy: 'parent_id',
  aggregates: aggregates({ id: ORDERED, parent_id: ORDERED, name: null, slug: null, position: NUMERIC }),
})
export class Categories {}

@RestModel({
  qualifiedName: laravelName('Products'),
  relations: ['category', 'productPrices', 'reviews', 'tags'],
  hidden: [...TIMESTAMPS, 'deleted_at'],
  softDelete: 'deleted_at',
  defaults: { is_active: true },
  fieldsByRole: { Administrator: ['price', 'internal_code'], Editor: ['stock'] },
  aggregates: aggregates({
    id: ORDERED,
    category_id: ORDERED,
    sku: null,
    name: null,
    description: null,
    price: NUMERIC,
    stock: NUMERIC,
    is_active: null,
    status: null,
    released_on: ORDERED,
    available_at: ORDERED,
    metadata: null,
    internal_code: null,
    deleted_at: ORDERED,
  }),
})
export class Products {}

@RestModel({
  qualifiedName: laravelName('ProductPrices'),
  relations: ['product'],
  hidden: TIMESTAMPS,
  aggregates: aggregates({ product_id: ORDERED, currency: null, amount: NUMERIC, valid_from: ORDERED }),
})
export class ProductPrices {}

@RestModel({
  qualifiedName: laravelName('Tags'),
  relations: [],
  hidden: TIMESTAMPS,
  aggregates: aggregates({ id: ORDERED, name: null, color: null }),
})
export class Tags {}

@RestModel({
  qualifiedName: laravelName('Reviews'),
  relations: ['product', 'user'],
  hidden: TIMESTAMPS,
  aggregates: aggregates({
    id: ORDERED,
    product_id: ORDERED,
    user_id: ORDERED,
    rating: NUMERIC,
    comment: null,
    reviewed_at: ORDERED,
  }),
})
export class Reviews {}

@RestModel({ qualifiedName: laravelName('AuditNotes'), relations: [], hidden: TIMESTAMPS, aggregates: aggregates({ severity: NUMERIC }) })
export class AuditNotes {}

const MODELS = { Users, UserProfiles, Skills, Categories, Products, ProductPrices, Tags, Reviews, AuditNotes };

/** `name:type`; `?` marks nullable. The primary key `id` is generated. */
function columns(definition: string): ColumnDefinition[] {
  const parsed = definition.split(' ').map((entry): ColumnDefinition => {
    const [name = '', type = 'string'] = entry.replace('?', '').split(':');
    const generated = name === 'id' ? { generated: true } : {};
    return { name, type: type as ColumnType, nullable: entry.endsWith('?'), ...generated };
  });
  return [...parsed, ...TIMESTAMPS.map((name): ColumnDefinition => ({ name, type: 'datetime', nullable: true }))];
}

function model(
  name: keyof typeof MODELS,
  table: string,
  definition: string,
  relations: ModelSource['relations'] = {},
  constraints: TableConstraints = {},
  extra: Partial<ModelSource> = {},
): MemoryModel {
  const source = columns(definition);
  const required = source.filter((column) => !column.nullable && !column.generated).map((column) => column.name);
  return {
    ref: MODELS[name],
    name,
    table,
    connection: 'main',
    primaryKey: ['id'],
    columns: source,
    timestamps: TIMESTAMPS,
    relations,
    constraints: { required, ...constraints },
    ...extra,
  };
}

const belongsTo = (localKey: string, target: () => ModelRef) =>
  ({ kind: 'belongsTo', target, localKey, foreignKey: 'id' }) as const;
const hasMany = (foreignKey: string, target: () => ModelRef) =>
  ({ kind: 'hasMany', target, localKey: 'id', foreignKey }) as const;
const belongsToMany = (
  table: string,
  parentKey: string,
  relatedKey: string,
  columns: readonly string[],
  target: () => ModelRef,
) =>
  ({
    kind: 'belongsToMany',
    target,
    localKey: 'id',
    foreignKey: 'id',
    pivot: { table, connection: 'main', parentKey, relatedKey, columns, outputKey: table },
  }) as const;

const STATUSES = ['draft', 'active', 'archived'];

export const catalogModels: readonly MemoryModel[] = [
  model(
    'Users',
    'users',
    'id:integer name email password is_active:boolean',
    {
      userProfiles: hasMany('user_id', () => UserProfiles),
      reviews: hasMany('user_id', () => Reviews),
      skills: belongsToMany('user_skills', 'user_id', 'skill_id', ['level', 'certified', 'note'], () => Skills),
    },
    { unique: [['email']], defaults: { is_active: true } },
  ),
  model(
    'UserProfiles',
    'user_profiles',
    'id:integer user_id:integer bio? birth_date:date? website?',
    { user: belongsTo('user_id', () => Users) },
    { unique: [['user_id']], references: { user_id: 'users' } },
  ),
  model('Skills', 'skills', 'id:integer name category?', {}, { unique: [['name']] }),
  model(
    'Categories',
    'categories',
    'id:integer parent_id:integer? name slug position:integer',
    {
      parent: belongsTo('parent_id', () => Categories),
      categories: hasMany('parent_id', () => Categories),
      products: hasMany('category_id', () => Products),
    },
    { unique: [['parent_id', 'slug']], references: { parent_id: 'categories' }, defaults: { position: 0 } },
  ),
  model(
    'Products',
    'products',
    'id:integer category_id:integer? sku name description? price:decimal stock:integer is_active:boolean status ' +
      'released_on:date? available_at:datetime? metadata:json? internal_code? deleted_at:datetime?',
    {
      category: belongsTo('category_id', () => Categories),
      productPrices: hasMany('product_id', () => ProductPrices),
      reviews: hasMany('product_id', () => Reviews),
      tags: belongsToMany('product_tags', 'product_id', 'tag_id', ['position', 'is_primary'], () => Tags),
    },
    {
      unique: [['sku']],
      references: { category_id: 'categories' },
      defaults: { stock: 0, is_active: true, status: 'draft' },
      checks: { price: (value) => Number(value) >= 0, status: (value) => STATUSES.includes(String(value)) },
    },
  ),
  model(
    'ProductPrices',
    'product_prices',
    'product_id:integer currency amount:decimal valid_from:date?',
    { product: belongsTo('product_id', () => Products) },
    { references: { product_id: 'products' } },
    { primaryKey: ['product_id', 'currency'] },
  ),
  model('Tags', 'tags', 'id:integer name color?', {}, { unique: [['name']] }),
  model(
    'Reviews',
    'reviews',
    'id:integer product_id:integer user_id:integer? rating:integer comment? reviewed_at:datetime?',
    { product: belongsTo('product_id', () => Products), user: belongsTo('user_id', () => Users) },
    {
      unique: [['product_id', 'user_id']],
      references: { product_id: 'products', user_id: 'users' },
      checks: { rating: (value) => Number(value) >= 1 && Number(value) <= 5 },
    },
  ),
  model(
    'AuditNotes',
    'audit_notes',
    'id:integer product_id:integer? code message severity:integer noted_on:date?',
    {},
    { unique: [['code']], defaults: { severity: 1 } },
    { connection: 'aux' },
  ),
];

export function seedCatalog(adapter: MemoryAdapter): void {
  for (const [connection, tables] of Object.entries(seed)) {
    for (const [table, rows] of Object.entries(tables)) adapter.seed(connection, table, rows as Row[]);
  }
}

export function createCatalogAdapter(models: readonly MemoryModel[] = catalogModels): MemoryAdapter {
  const connections = {
    main: { dialect: 'postgres', maxParameters: 65_535 },
    aux: { dialect: 'postgres', maxParameters: 65_535 },
  } as const;
  const adapter = new MemoryAdapter(models, connections, {
    'main.product_tags': {
      references: { product_id: 'products', tag_id: 'tags' },
      defaults: { position: 0, is_primary: false },
    },
    'main.user_skills': {
      references: { user_id: 'users', skill_id: 'skills' },
      defaults: { level: 1, certified: false, note: null },
    },
  });
  seedCatalog(adapter);
  return adapter;
}

// ── Rules, as the generated Laravel application declares them ─────────────────

function simple(ref: ModelRef, key: string, fields: Readonly<Record<string, [number, 'unique' | null]>>): ModelRules {
  const attributes = Object.entries(fields);
  return {
    create: ({ laravel }) =>
      Object.fromEntries(
        attributes.map(([name, [max, unique]]) => [
          name,
          [...(unique ? [laravel.required] : []), laravel.max(max), ...(unique ? [laravel.unique(ref, name)] : [])],
        ]),
      ),
    update: ({ id, laravel }) => ({
      id: [laravel.required],
      ...Object.fromEntries(
        attributes.map(([name, [max, unique]]) => [
          name,
          [laravel.max(max), ...(unique ? [laravel.unique(ref, name, { ignore: id })] : [])],
        ]),
      ),
    }),
    bulk_update: ({ laravel }) => ({ [key]: [laravel.required, laravel.array], [`${key}.*.id`]: [laravel.required, laravel.exists(ref)] }),
    bulk_delete: ({ laravel, database }) => ({
      [key]: [laravel.required, laravel.array, database.idsExist({ model: ref })],
    }),
  };
}

const productFields = (laravel: Parameters<ModelRules[string]>[0]['laravel'], prefix = '') => ({
  [`${prefix}category_id`]: [laravel.exists(Categories)],
  [`${prefix}sku`]: [laravel.max(20)],
  [`${prefix}name`]: [laravel.max(100)],
  [`${prefix}price`]: [],
  [`${prefix}is_active`]: [laravel.boolean],
  [`${prefix}status`]: [laravel.max(20)],
  [`${prefix}released_on`]: [laravel.date],
  [`${prefix}available_at`]: [laravel.date],
  [`${prefix}internal_code`]: [laravel.max(40)],
});

/** Rules of the reviews of one parent. */
const reviewRules: ModelRules = {
  'reviews.create': ({ parentId, laravel }) => ({
    user_id: [laravel.exists(Users), laravel.unique(Reviews, 'user_id', { where: { product_id: parentId } })],
    rating: [laravel.required],
  }),
  'reviews.bulk_create': ({ parentId, laravel, database }) => ({
    reviews: [laravel.required, laravel.array],
    'reviews.*.user_id': [
      laravel.exists(Users),
      database.uniqueCompositeInArray({
        model: Reviews,
        column: 'user_id',
        arrayKey: 'reviews',
        conditions: { product_id: Number(parentId) },
      }),
    ],
    'reviews.*.rating': [laravel.required],
  }),
  'reviews.update': ({ id, parentId, laravel }) => ({
    user_id: [laravel.unique(Reviews, 'user_id', { ignore: id, where: { product_id: parentId } })],
  }),
  'reviews.bulk_update': ({ laravel }) => ({
    reviews: [laravel.required, laravel.array],
    'reviews.*.id': [laravel.required, laravel.exists(Reviews)],
  }),
  'reviews.delete': ({ id, laravel }) => ({ id: [laravel.exists(Reviews, id)] }),
  'reviews.bulk_delete': ({ laravel, database }) => ({
    reviews: [laravel.required, laravel.array, database.idsExist({ model: Reviews })],
  }),
};

export const catalogRules = new Map<ModelRef, ModelRules>([
  [
    Products,
    {
      ...reviewRules,
      'product_prices.update': ({ laravel }) => ({ product_id: [laravel.required] }),
      'product_prices.delete': ({ laravel }) => ({ product_id: [laravel.required] }),
      'tags.attach': ({ laravel }) => ({
        tag_id: [laravel.required, laravel.exists(Tags)],
        position: [laravel.integer],
        is_primary: [laravel.boolean],
      }),
      create: ({ laravel }) => ({
        ...productFields(laravel),
        sku: [laravel.required, laravel.max(20), laravel.unique(Products, 'sku', { active: true })],
        name: [laravel.required, laravel.max(100)],
        price: [laravel.required],
      }),
      bulk_create: ({ laravel, database }) => ({
        products: [laravel.required, laravel.array],
        ...productFields(laravel, 'products.*.'),
        'products.*.sku': [
          laravel.required,
          laravel.max(20),
          database.uniqueCompositeInArray({ model: Products, column: 'sku', arrayKey: 'products', excludeTrashed: true }),
        ],
        'products.*.name': [laravel.required, laravel.max(100)],
        'products.*.price': [laravel.required],
      }),
      update: ({ id, laravel }) => ({
        id: [laravel.required],
        ...productFields(laravel),
        sku: [laravel.max(20), laravel.unique(Products, 'sku', { ignore: id, active: true })],
      }),
      bulk_update: ({ laravel, database }) => ({
        products: [laravel.required, laravel.array],
        'products.*.id': [laravel.required, laravel.exists(Products)],
        ...productFields(laravel, 'products.*.'),
        'products.*.sku': [
          laravel.max(20),
          database.uniqueCompositeInArray({
            model: Products,
            column: 'sku',
            arrayKey: 'products',
            ignoreField: 'id',
            excludeTrashed: true,
          }),
        ],
      }),
      bulk_delete: ({ laravel, database }) => ({
        products: [laravel.required, laravel.array, database.idsExistNotDeleted({ model: Products })],
      }),
    },
  ],
  [
    Categories,
    {
      'categories.create': ({ parentId, laravel }) => ({
        name: [laravel.required, laravel.max(60)],
        slug: [laravel.required, laravel.unique(Categories, 'slug', { where: { parent_id: parentId } })],
      }),
      create: ({ data, laravel }) => ({
        parent_id: [laravel.exists(Categories)],
        name: [laravel.required, laravel.max(60)],
        slug: [
          laravel.required,
          laravel.max(60),
          laravel.unique(Categories, 'slug', { where: { parent_id: data['parent_id'] } }),
        ],
      }),
      update: ({ id, data, laravel }) => ({
        id: [laravel.required],
        parent_id: [laravel.exists(Categories)],
        slug: [laravel.max(60), laravel.unique(Categories, 'slug', { ignore: id, where: { parent_id: data['parent_id'] } })],
      }),
    },
  ],
  [
    ProductPrices,
    {
      create: ({ laravel }) => ({
        product_id: [laravel.required, laravel.exists(Products)],
        currency: [laravel.required, laravel.max(3)],
        amount: [laravel.required],
      }),
    },
  ],
  [Tags, simple(Tags, 'tags', { name: [40, 'unique'], color: [20, null] })],
  [
    Users,
    {
      'skills.create': ({ laravel }) => ({
        name: [laravel.required, laravel.max(60), laravel.unique(Skills, 'name')],
      }),
      'skills.bulk_create': ({ laravel, database }) => ({
        skills: [laravel.required, laravel.array],
        'skills.*.name': [
          laravel.required,
          database.uniqueCompositeInArray({ model: Skills, column: 'name', arrayKey: 'skills' }),
        ],
      }),
      'skills.update': ({ id, laravel }) => ({ name: [laravel.unique(Skills, 'name', { ignore: id })] }),
      'skills.bulk_delete': ({ laravel }) => ({ skills: [laravel.required, laravel.array] }),
      create: ({ laravel }) => ({
        name: [laravel.required, laravel.max(80)],
        email: [laravel.required, laravel.max(120), laravel.unique(Users, 'email')],
        password: [laravel.required, laravel.max(255)],
        is_active: [laravel.boolean],
      }),
    },
  ],
  [
    AuditNotes,
    {
      create: ({ laravel }) => ({
        code: [laravel.required, laravel.max(30), laravel.unique(AuditNotes, 'code')],
        message: [laravel.required, laravel.max(200)],
      }),
    },
  ],
]);
