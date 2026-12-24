import 'reflect-metadata';
import { Controller, Inject, Injectable, Module } from '@nestjs/common';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { getDataSourceToken, InjectRepository, TypeOrmModule } from '@nestjs/typeorm';
import { BeforeInsert, Column, DataSource, Entity, EventSubscriber, PrimaryGeneratedColumn, Repository } from 'typeorm';
import type { EntitySubscriberInterface, UpdateEvent } from 'typeorm';
import {
  BaseEntity,
  BaseService,
  CrossConnectionRelation,
  GenericRestModule,
  injectParams,
  mergeConfig,
  REST_GENERIC_CONFIG,
  RestController,
  RestExceptionFilter,
  RGC_RUNTIME,
  RgcCacheService,
  useLaravelBodies,
} from '../src';
import type { CoreRuntime, RestGenericConfig, RgcCacheStore } from '../src';

@Entity('owners')
class Owner extends BaseEntity {
  static override readonly MODEL = 'owner';
  static override readonly RELATIONS = ['notes'] as const;
  static override readonly HIDDEN = ['secret'] as const;
  @PrimaryGeneratedColumn() id!: number;
  @Column() name!: string;
  @Column({ nullable: true }) secret!: string;
  @CrossConnectionRelation({ kind: 'hasMany', target: () => Note, localKey: 'id', foreignKey: 'owner_id' }) notes!: Note[];

  @BeforeInsert()
  hash(): void {
    if (this.secret) this.secret = `hashed:${this.secret}`;
  }
}

@EventSubscriber()
class HashOnUpdate implements EntitySubscriberInterface<Owner> {
  listenTo() {
    return Owner;
  }
  beforeUpdate({ entity }: UpdateEvent<Owner>): void {
    if (typeof entity?.['secret'] === 'string') entity['secret'] = `hashed:${entity['secret']}`;
  }
}

/** Lives on another connection and has no service: only the module can find it. */
@Entity('notes')
class Note extends BaseEntity {
  static override readonly MODEL = 'note';
  @PrimaryGeneratedColumn() id!: number;
  @Column({ type: 'int' }) owner_id!: number;
  @Column() text!: string;
}

@Injectable()
class OwnerService extends BaseService<Owner> {
  constructor(
    @InjectRepository(Owner) repo: Repository<Owner>,
    @Inject(REST_GENERIC_CONFIG) config: RestGenericConfig,
    cache: RgcCacheService,
  ) {
    super(repo, config, cache);
  }
}

@Controller('owners')
class OwnerController extends RestController<Owner> {
  constructor(service: OwnerService) {
    super(service, { relations: { notes: {} } });
  }
}

/** Asynchronous store, like Redis. */
class RemoteStore implements RgcCacheStore {
  readonly data = new Map<string, unknown>();
  reads = 0;
  async get(key: string): Promise<unknown> {
    await Promise.resolve();
    this.reads += 1;
    return this.data.get(key);
  }
  async set(key: string, value: unknown): Promise<void> {
    await Promise.resolve();
    this.data.set(key, value);
  }
}

const sqlite = { type: 'sqlite', database: ':memory:', synchronize: true } as const;
const store = new RemoteStore();

@Module({
  imports: [
    TypeOrmModule.forRoot({ ...sqlite, entities: [Owner], subscribers: [HashOnUpdate] }),
    TypeOrmModule.forRoot({ ...sqlite, name: 'notes', entities: [Note] }),
    TypeOrmModule.forFeature([Owner]),
    GenericRestModule.forRoot({ config: { cache: { enabled: true, ttl: 10 } }, cacheStore: store }),
  ],
  providers: [OwnerService],
  controllers: [OwnerController],
})
class AppModule {}

describe('GenericRestModule', () => {
  let app: INestApplication;
  let url: string;
  const send = async (method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> => {
    const init = body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) };
    const response = await fetch(`${url}${path}`, { method, ...init });
    return { status: response.status, body: await response.json() };
  };

  beforeEach(async () => {
    const module = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = module.createNestApplication();
    useLaravelBodies(app);
    app.useGlobalFilters(new RestExceptionFilter());
    app.useLogger(false);
    await app.listen(0, '127.0.0.1');
    url = await app.getUrl();
  });
  afterEach(() => app.close());

  it('shares one configuration, cache and runtime', () => {
    expect(app.get<RestGenericConfig>(REST_GENERIC_CONFIG).cache).toMatchObject({ enabled: true, ttl: 10 });
    expect(app.get(RgcCacheService)).toBeInstanceOf(RgcCacheService);
    expect(app.get(OwnerService).runtime).toBe(app.get<CoreRuntime>(RGC_RUNTIME));
  });

  it('relates models of two connections and writes each on its own', async () => {
    await send('POST', '/owners', { name: 'Ada' });
    expect(await send('POST', '/owners/1/notes', { text: 'first' })).toMatchObject({ status: 201, body: { model: { owner_id: 1 } } });
    expect((await send('GET', '/owners?relations=["notes"]')).body.data).toMatchObject([{ name: 'Ada', notes: [{ text: 'first' }] }]);
    expect((await send('GET', '/owners?oper={"notes":{"and":["text|=|none"]}}')).body.data).toEqual([]);
    expect(await app.get<DataSource>(getDataSourceToken('notes')).getRepository(Note).count()).toBe(1);
  });

  it('serves cached lists until a write commits, with an asynchronous store', async () => {
    await send('POST', '/owners', { name: 'Ada' });
    await send('GET', '/owners');
    // Behind the library's back: the cached answer must hide it.
    await app.get(DataSource).query(`UPDATE owners SET name = 'Changed'`);
    expect((await send('GET', '/owners')).body.data[0].name).toBe('Ada');
    expect(store.reads).toBeGreaterThan(0);
    await send('PUT', '/owners/1', { name: 'Eve' });
    expect((await send('GET', '/owners')).body.data[0].name).toBe('Eve');
  });

  it('runs entity listeners and subscribers, and never answers a hidden column', async () => {
    const stored = async () => ((await app.get(DataSource).query('SELECT secret FROM owners')) as { secret: string }[])[0]?.secret;
    const created = await send('POST', '/owners', { name: 'Ada', secret: 'one' });
    expect(await stored()).toBe('hashed:one');
    await send('PUT', '/owners/1', { secret: 'two' });
    expect(await stored()).toBe('hashed:two');
    expect(JSON.stringify([created, await send('GET', '/owners')])).not.toContain('hashed');
    expect((await send('GET', '/owners?attr={"secret":"x"}')).status).toBe(400);
  });

  it('accepts asynchronous options', async () => {
    const module = await Test.createTestingModule({
      imports: [GenericRestModule.forRootAsync({ useFactory: () => Promise.resolve({ config: { filtering: { maxDepth: 2 } } }) })],
    }).compile();
    expect(module.get<RestGenericConfig>(REST_GENERIC_CONFIG).filtering.maxDepth).toBe(2);
    await module.close();
  });
});

describe('helpers', () => {
  it('merges the lifetime of each cached method', () => {
    expect(mergeConfig({ cache: { ttlByMethod: { list_all: 120 } } }).cache.ttlByMethod).toEqual({ list_all: 120, get_one: 30 });
    expect(mergeConfig().cache.enabled).toBe(false);
  });

  it('injects parameters in the getter-only query of Express 5', () => {
    const prototype = Object.defineProperty({}, 'query', { get: () => ({ page: '2', select: 'old' }) });
    const request = Object.create(prototype) as { query: unknown };
    const next = jest.fn();
    injectParams({ select: 'id' })(request as never, {}, next);
    expect(request.query).toEqual({ page: '2', select: 'id' });
    expect(next).toHaveBeenCalled();
  });
});
