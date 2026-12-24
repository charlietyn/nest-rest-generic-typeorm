import 'reflect-metadata';
import { Column, DeleteDateColumn, Entity, JoinColumn, JoinTable, ManyToMany, ManyToOne, OneToMany, OneToOne, PrimaryColumn, PrimaryGeneratedColumn } from 'typeorm';
import type { DataSource, Relation } from 'typeorm';
import { BaseEntity, BaseService, BelongsToMany, DEFAULT_CONFIG, RelationService, RestModel, SYSTEM_CONTEXT } from '../src';
import type { Row } from '../src';
import { openSqlite } from './support/sqlite';

@Entity('authors')
class Author extends BaseEntity {
  static override readonly MODEL = 'author';
  static override readonly RELATIONS = ['books', 'card', 'tags', 'genres'] as const;
  @PrimaryGeneratedColumn() id!: number;
  @Column() name!: string;
  @Column({ select: false, default: 'secret' }) password!: string;
  @DeleteDateColumn() deleted_at!: Date | null;
  @OneToMany(() => Book, (book) => book.author) books!: Book[];
  @OneToOne(() => Card, (card) => card.author) card!: Relation<Card>;
  @ManyToMany(() => Genre, (genre) => genre.authors) @JoinTable({ name: 'author_genres' }) genres!: Genre[];
  @BelongsToMany(() => Tag, { through: () => AuthorTag, parentKey: 'author_id', relatedKey: 'tag_id' }) tags!: Tag[];
}

/** Its foreign key has no property of its own: the database column names it. */
@Entity('books')
class Book extends BaseEntity {
  static override readonly MODEL = 'book';
  static override readonly RELATIONS = ['author'] as const;
  @PrimaryGeneratedColumn() id!: number;
  @Column() title!: string;
  @ManyToOne(() => Author, (author) => author.books) @JoinColumn({ name: 'author_id' }) author!: Relation<Author>;
}

@Entity('cards')
class Card extends BaseEntity {
  @PrimaryColumn() code!: string;
  @OneToOne(() => Author, (author) => author.card) @JoinColumn({ name: 'author_id' }) author!: Relation<Author>;
}

@Entity('genres')
class Genre extends BaseEntity {
  static override readonly RELATIONS = ['authors'] as const;
  @PrimaryGeneratedColumn() id!: number;
  @Column() name!: string;
  @ManyToMany(() => Author, (author) => author.genres) authors!: Author[];
}

@Entity('tags')
class Tag extends BaseEntity {
  static override readonly MODEL = 'tag';
  @PrimaryGeneratedColumn() id!: number;
  @Column() name!: string;
}

@Entity('author_tags')
@RestModel({ hidden: ['internal'] })
class AuthorTag {
  @PrimaryGeneratedColumn() id!: number;
  @Column() author_id!: number;
  @Column() tag_id!: number;
  @Column({ type: 'varchar', nullable: true }) note!: string | null;
  @Column({ default: 'x' }) internal!: string;
}

class Authors extends BaseService<Author> {}
class Genres extends BaseService<Genre> {}

describe('relations read from TypeORM metadata', () => {
  let ds: DataSource;
  let authors: Authors;
  let relations: RelationService;

  beforeEach(async () => {
    ds = await openSqlite([Author, Book, Card, Genre, Tag, AuthorTag]);
    authors = new Authors(ds.getRepository(Author), DEFAULT_CONFIG);
    relations = new RelationService(authors, { books: {}, tags: { pivotColumns: ['note'] }, genres: {} });
    await ds.getRepository(Author).save([{ name: 'Ada' }, { name: 'Bob' }]);
    await ds.getRepository(Tag).save([{ name: 'new' }, { name: 'sale' }, { name: 'hot' }]);
    await ds.getRepository(Genre).save([{ name: 'novel', authors: [{ id: 1 }, { id: 2 }] }, { name: 'poetry', authors: [{ id: 1 }] }]);
    await ds.getRepository(Card).save({ code: 'A-1', author: { id: 1 } });
  });
  afterEach(() => ds.destroy());

  it('describes keys, hidden columns and every kind of relation', () => {
    const { model } = authors;
    expect(model).toMatchObject({ modelKey: 'author', primaryKey: 'id', softDeleteColumn: 'deleted_at' });
    expect(model.hidden).toContain('password');
    const shape = Object.fromEntries(Object.values(model.relations).map(({ name, kind, localKey, foreignKey }) => [name, [kind, localKey, foreignKey]]));
    expect(shape).toEqual({
      books: ['hasMany', 'id', 'author_id'],
      card: ['hasOne', 'id', 'author_id'],
      genres: ['belongsToMany', 'id', 'id'],
      tags: ['belongsToMany', 'id', 'id'],
    });
    expect(model.relations['tags']?.pivot).toMatchObject({ table: 'author_tags', columns: ['note'] });
  });

  it('creates and lists the children of one parent', async () => {
    await relations.create('books', 1, { title: 'One' }, false, SYSTEM_CONTEXT);
    await relations.create('books', 2, { title: 'Two' }, false, SYSTEM_CONTEXT);
    const { data } = (await authors.list({ relations: ['books', 'card'], orderby: [{ id: 'asc' }] })) as { data: Row[] };
    expect(data).toMatchObject([
      { name: 'Ada', books: [{ title: 'One', author_id: 1 }], card: { code: 'A-1' } },
      { name: 'Bob', books: [{ title: 'Two' }], card: null },
    ]);
  });

  it('works on a plain @ManyToMany from both sides', async () => {
    const { data } = (await authors.list({ relations: ['genres'], orderby: [{ id: 'asc' }] })) as { data: Row[] };
    expect(data).toMatchObject([{ genres: [{ name: 'novel' }, { name: 'poetry' }] }, { genres: [{ name: 'novel' }] }]);
    const genres = new Genres(ds.getRepository(Genre), DEFAULT_CONFIG);
    expect(await genres.list({ oper: { authors: { and: ['name|=|Bob'] } } })).toMatchObject({ data: [{ name: 'novel' }] });
    expect(await relations.attach('genres', 2, [2], 'sync', SYSTEM_CONTEXT)).toEqual({ attached: [2], detached: [1], updated: [] });
  });

  it('attaches, syncs and detaches with declared pivot attributes only', async () => {
    const links = () => ds.getRepository(AuthorTag).find({ order: { tag_id: 'ASC' } });
    await relations.attach('tags', 1, { tag_id: 1, note: 'keep', internal: 'mine', nope: 1 }, 'single', SYSTEM_CONTEXT);
    await relations.attach('tags', 1, [{ tag_id: 2, note: 'b' }, 3], 'bulk', SYSTEM_CONTEXT);
    expect(await links()).toMatchObject([{ note: 'keep', internal: 'x' }, { note: 'b' }, { note: null }]);
    expect(await relations.attach('tags', 1, [1, 2], 'sync', SYSTEM_CONTEXT)).toEqual({ attached: [], detached: [3], updated: [] });
    const { data } = (await authors.list({ relations: ['tags'], attr: { id: 1 } })) as { data: Row[] };
    expect(data[0]?.['tags']).toMatchObject([{ id: 1, pivot: { author_id: 1, tag_id: 1, note: 'keep' } }, { id: 2 }]);
    expect(JSON.stringify(data)).not.toMatch(/internal|secret/);
    expect(await ds.getRepository(Tag).count()).toBe(3);
  });

  it('soft deletes, and leaves trashed rows out of relations', async () => {
    await authors.destroy(2);
    expect(await ds.getRepository(Author).findOne({ where: { id: 2 }, withDeleted: true })).toMatchObject({ name: 'Bob' });
    const genres = new Genres(ds.getRepository(Genre), DEFAULT_CONFIG);
    expect(await genres.list({ relations: ['authors'], attr: { id: 1 } })).toMatchObject({ data: [{ authors: [{ name: 'Ada' }] }] });
    expect(await authors.restore(2)).toMatchObject({ success: true });
  });
});
