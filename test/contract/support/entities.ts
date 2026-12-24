import { EntitySchema } from 'typeorm';
import type { ColumnType, EntitySchemaColumnOptions, EntitySchemaRelationOptions } from 'typeorm';
import { BelongsToMany } from '../../../src/adapter/through';
import { RestModel } from '../../../src/core/index';
import type { ModelRef } from '../../../src/core/index';
import {
  AuditNotes,
  Categories,
  ProductPrices,
  Products,
  Reviews,
  Skills,
  Tags,
  UserProfiles,
  Users,
} from '../../core/support/catalog';

// The catalog's classes mapped with TypeORM: the core reads the columns, keys and relations from here.

export type TestDialect = 'postgres' | 'mysql' | 'mssql' | 'sqlite';

/** Pivot tables: entities of their own, so that their attributes travel with the relation. */
export class ProductTags {}
export class UserSkills {}
for (const pivot of [ProductTags, UserSkills]) RestModel({ hidden: ['created_at', 'updated_at'] })(pivot);

BelongsToMany(() => Tags, { through: () => ProductTags, parentKey: 'product_id', relatedKey: 'tag_id', as: 'product_tags' })(
  Products.prototype,
  'tags',
);
BelongsToMany(() => Skills, { through: () => UserSkills, parentKey: 'user_id', relatedKey: 'skill_id', as: 'user_skills' })(
  Users.prototype,
  'skills',
);

type Kind = 'integer' | 'string' | 'text' | 'boolean' | 'decimal' | 'date' | 'datetime' | 'json';

function typeOf(kind: Kind, dialect: TestDialect): Pick<EntitySchemaColumnOptions, 'type' | 'length' | 'precision' | 'scale'> {
  const datetime: Record<TestDialect, ColumnType> = { postgres: 'timestamp', mysql: 'datetime', mssql: 'datetime2', sqlite: 'datetime' };
  const json: Record<TestDialect, ColumnType> = { postgres: 'jsonb', mysql: 'json', mssql: 'simple-json', sqlite: 'simple-json' };
  switch (kind) {
    case 'integer':
      return { type: 'int' };
    case 'string':
      return dialect === 'mssql' ? { type: 'nvarchar', length: 255 } : { type: 'varchar', length: 255 };
    case 'text':
      return dialect === 'mssql' ? { type: 'nvarchar', length: 'MAX' } : { type: 'text' };
    case 'boolean':
      return { type: Boolean };
    case 'decimal':
      return { type: 'decimal', precision: 12, scale: 2 };
    case 'date':
      return { type: 'date' };
    case 'datetime':
      return { type: datetime[dialect], ...(dialect === 'sqlite' ? {} : { precision: 0 }) };
    case 'json':
      return { type: json[dialect] };
  }
}

interface Declaration {
  target: ModelRef & Function;
  table: string;
  /** `name:kind`; `?` marks a nullable column and `*` a key. The key `id` is generated. */
  columns: string;
  relations?: Record<string, EntitySchemaRelationOptions>;
}

const belongsTo = (target: ModelRef, column: string, inverse?: string): EntitySchemaRelationOptions => ({
  type: 'many-to-one',
  target: (target as Function).name,
  joinColumn: { name: column, referencedColumnName: 'id' },
  ...(inverse ? { inverseSide: inverse } : {}),
});
const hasMany = (target: ModelRef, inverse: string): EntitySchemaRelationOptions => ({
  type: 'one-to-many',
  target: (target as Function).name,
  inverseSide: inverse,
});

const MAIN: readonly Declaration[] = [
  {
    target: Users,
    table: 'users',
    columns: 'id:integer* name:string email:string password:string is_active:boolean',
    relations: { userProfiles: hasMany(UserProfiles, 'user'), reviews: hasMany(Reviews, 'user') },
  },
  {
    target: UserProfiles,
    table: 'user_profiles',
    columns: 'id:integer* user_id:integer bio:text? birth_date:date? website:string?',
    relations: { user: belongsTo(Users, 'user_id', 'userProfiles') },
  },
  { target: Skills, table: 'skills', columns: 'id:integer* name:string category:string?' },
  {
    target: UserSkills,
    table: 'user_skills',
    columns: 'id:integer* user_id:integer skill_id:integer level:integer certified:boolean note:string?',
  },
  {
    target: Categories,
    table: 'categories',
    columns: 'id:integer* parent_id:integer? name:string slug:string position:integer',
    relations: {
      parent: belongsTo(Categories, 'parent_id', 'categories'),
      categories: hasMany(Categories, 'parent'),
      products: hasMany(Products, 'category'),
    },
  },
  {
    target: Products,
    table: 'products',
    columns:
      'id:integer* category_id:integer? sku:string name:string description:text? price:decimal stock:integer ' +
      'is_active:boolean status:string released_on:date? available_at:datetime? metadata:json? internal_code:string?',
    relations: {
      category: belongsTo(Categories, 'category_id', 'products'),
      productPrices: hasMany(ProductPrices, 'product'),
      reviews: hasMany(Reviews, 'product'),
    },
  },
  {
    target: ProductPrices,
    table: 'product_prices',
    columns: 'product_id:integer* currency:string* amount:decimal valid_from:date?',
    relations: { product: belongsTo(Products, 'product_id', 'productPrices') },
  },
  { target: Tags, table: 'tags', columns: 'id:integer* name:string color:string?' },
  {
    target: ProductTags,
    table: 'product_tags',
    columns: 'product_id:integer* tag_id:integer* position:integer is_primary:boolean',
  },
  {
    target: Reviews,
    table: 'reviews',
    columns: 'id:integer* product_id:integer user_id:integer? rating:integer comment:text? reviewed_at:datetime?',
    relations: { product: belongsTo(Products, 'product_id', 'reviews'), user: belongsTo(Users, 'user_id', 'reviews') },
  },
];

const AUX: readonly Declaration[] = [
  {
    target: AuditNotes,
    table: 'audit_notes',
    columns: 'id:integer* product_id:integer? code:string message:string severity:integer noted_on:date?',
  },
];

function schema({ target, table, columns, relations }: Declaration, dialect: TestDialect): EntitySchema {
  const declared = columns.split(' ').map((entry): [string, EntitySchemaColumnOptions] => {
    const [name = '', kind = 'string'] = entry.replace(/[?*]$/, '').split(':');
    return [
      name,
      {
        ...typeOf(kind as Kind, dialect),
        nullable: entry.endsWith('?'),
        primary: entry.endsWith('*'),
        ...(name === 'id' ? { generated: 'increment' } : {}),
        // SQLite cannot be asked for the default of a column: TypeORM has to know it.
        ...(name === 'position' ? { default: 0 } : {}),
        ...(name === 'is_primary' ? { default: false } : {}),
      },
    ];
  });
  const datetime = { ...typeOf('datetime', dialect), nullable: true };
  return new EntitySchema({
    name: target.name,
    target,
    tableName: table,
    columns: {
      ...Object.fromEntries(declared),
      created_at: { ...datetime, createDate: true },
      updated_at: { ...datetime, updateDate: true },
      ...(target === Products ? { deleted_at: { ...datetime, deleteDate: true } } : {}),
    },
    relations: relations ?? {},
  });
}

export function catalogEntities(connection: 'main' | 'aux', dialect: TestDialect): EntitySchema[] {
  return (connection === 'main' ? MAIN : AUX).map((declaration) => schema(declaration, dialect));
}
