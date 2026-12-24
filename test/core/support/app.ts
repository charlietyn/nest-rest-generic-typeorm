import 'reflect-metadata';
import { Body, Controller, Get, HttpCode, Module, NotFoundException, Param, Post, Put, Req, UseGuards } from '@nestjs/common';
import type { CanActivate, DynamicModule, ExecutionContext, INestApplication, LoggerService } from '@nestjs/common';
import { HttpException } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { RestEndpoint } from '../../../src/core/abilities.js';
import type { CacheOptions } from '../../../src/core/cache.js';
import { RestExceptionFilter } from '../../../src/core/exception-filter.js';
import type { ModelRef } from '../../../src/core/metadata.js';
import type { HttpRequest } from '../../../src/core/request-context.js';
import type { OrmAdapter } from '../../../src/core/ports.js';
import { useLaravelBodies } from '../../../src/core/request-input.js';
import { ResourceService } from '../../../src/core/resource-service.js';
import { REST_ENDPOINTS, RestController, UserRelationRoutes } from '../../../src/core/rest-controller.js';
import type { RestControllerOptions } from '../../../src/core/rest-controller.js';
import { createCoreRuntime } from '../../../src/core/runtime.js';
import type { CoreRuntime, CoreRuntimeOptions } from '../../../src/core/runtime.js';
import { arrayCount, DatabaseRules, validateRules } from '../../../src/core/validation-rules.js';
import type { ValidationRule } from '../../../src/core/validation-rules.js';
import {
  AuditNotes,
  catalogRules,
  Categories,
  createCatalogAdapter,
  ProductPrices,
  Products,
  Reviews,
  Skills,
  Tags,
  UserProfiles,
  Users,
} from './catalog.js';
import { CatalogValidator } from './laravel-rules.js';
import type { MemoryAdapter } from './memory-adapter.js';

/** Identity from `Authorization: Bearer user-<id>`. */
class BearerGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest<{ headers: Record<string, string | undefined>; user?: unknown }>();
    const id = /^Bearer user-(\d+)$/.exec(request.headers['authorization'] ?? '')?.[1];
    if (id === undefined) {
      const [message, context_] = request.headers['authorization']
        ? ['Invalid token structure', 'jwt_verification']
        : ['Authentication required', 'missing_credentials'];
      throw new HttpException({ error: 'AUTHENTICATION_FAILED', message, context: context_ }, 401);
    }
    request.user = { id: Number(id) };
    return true;
  }
}

interface ResourceDeclaration extends RestControllerOptions {
  path: string;
  model: ModelRef;
  cache?: CacheOptions;
}

const PRODUCT_RELATIONS = {
  product_prices: { relation: 'productPrices' },
  reviews: { reparent: true },
  tags: { pivotColumns: ['position', 'is_primary'] },
} as const;

const RESOURCES: readonly ResourceDeclaration[] = [
  { path: 'catalog/products', model: Products, relations: PRODUCT_RELATIONS },
  { path: 'catalog/categories', model: Categories, relations: { categories: {}, products: {} } },
  { path: 'catalog/tags', model: Tags },
  { path: 'catalog/reviews', model: Reviews },
  { path: 'catalog/skills', model: Skills },
  { path: 'catalog/user-profiles', model: UserProfiles },
  { path: 'catalog/product-prices', model: ProductPrices },
  { path: 'catalog/audit-notes', model: AuditNotes },
  { path: 'rgc/categories', model: Categories },
  { path: 'rgc/users', model: Users },
  { path: 'rgc/cached/tags', model: Tags, cache: { enabled: true, ttl: 300 } },
];

export class CatalogController extends RestController {}

function resource(runtime: CoreRuntime, { path, model, cache, ...options }: ResourceDeclaration) {
  @UseGuards(BearerGuard)
  @Controller(`admin/${path}`)
  class Resource extends CatalogController {
    constructor() {
      super(new ResourceService(runtime, model, cache ? { cache } : {}), options);
    }
  }
  return Resource;
}

function controllers(runtime: CoreRuntime) {
  @UseGuards(BearerGuard)
  @Controller('admin/catalog/users')
  @UserRelationRoutes('skills')
  class UsersController extends RestController {
    constructor() {
      super(new ResourceService(runtime, Users), {
        relations: {
          skills: { pivotColumns: ['level', 'certified', 'note'] },
          user_profiles: { relation: 'userProfiles' },
          reviews: {},
        },
      });
    }
  }

  @UseGuards(BearerGuard)
  @Controller('admin/rgc/products')
  class LibraryProducts extends RestController {
    private readonly silent = new ResourceService(runtime, Products, { fieldWriteMode: 'silent' });
    private readonly strict = new ResourceService(runtime, Products, { fieldWriteMode: 'strict' });

    constructor() {
      // The library's own routes: assignments, not records.
      const tags = { ...PRODUCT_RELATIONS.tags, writes: 'links' } as const;
      super(new ResourceService(runtime, Products), {
        relations: { ...PRODUCT_RELATIONS, tags, reviews: { writes: 'links' } },
      });
    }

    @Put(':id/role-silent')
    @RestEndpoint(REST_ENDPOINTS.update)
    roleSilent(@Req() request: HttpRequest, @Param('id') id: string): Promise<unknown> {
      return this.silent.update(id, request.body, this.context(request));
    }

    @Put(':id/role-strict')
    @RestEndpoint(REST_ENDPOINTS.update)
    async roleStrict(@Req() request: HttpRequest, @Param('id') id: string): Promise<unknown> {
      return this.strict.update(id, request.body, this.context(request));
    }
  }

  const rules = new DatabaseRules(runtime.adapter);
  const pivot = { model: Products, relation: 'tags', owner: 1, column: 'name' };
  const slug = { model: Categories, column: 'slug', arrayKey: 'categories', conditions: { parent_id: 1 } };
  const fixtures: Readonly<Record<string, Readonly<Record<string, readonly ValidationRule[]>>>> = {
    'array-count-between': { items: [arrayCount({ min: 2, max: 3 })] },
    'array-count-min': { items: [arrayCount({ min: 2 })] },
    'array-count-max': { items: [arrayCount({ max: 2 })] },
    'array-count-exact': { items: [arrayCount({ min: 2, max: 2 })] },
    'ids-exist': { ids: [rules.idsExist({ model: Products })] },
    'ids-exist-active': { ids: [rules.idsExist({ model: Products, conditions: { is_active: true } })] },
    'ids-exist-soft': { ids: [rules.idsExistNotDeleted({ model: Products })] },
    'ids-not-deleted': { ids: [rules.idsExistNotDeleted({ model: Products })] },
    'ids-any-status': { ids: [rules.idsExistWithAnyStatus({ model: Products, statuses: ['active', 'draft'] })] },
    'ids-date-range': {
      ids: [
        rules.idsExistWithDateRange({
          model: Products,
          dateColumn: 'released_on',
          startDate: '2024-01-01',
          endDate: '2024-12-31',
        }),
      ],
    },
    'ids-custom-query': {
      ids: [
        rules.idsMatching({
          model: Products,
          where: { kind: 'condition', column: 'stock', operator: 'gt', value: 0 },
        }),
      ],
    },
    'unique-composite': { 'categories.*.slug': [rules.uniqueCompositeInArray(slug)] },
    'unique-composite-ignore': {
      'categories.*.slug': [rules.uniqueCompositeInArray({ ...slug, ignoreField: 'id' })],
    },
    'unique-in-pivot': { name: [rules.uniqueInPivot(pivot)] },
    'unique-in-pivot-array': {
      'tags.*.name': [rules.uniqueInPivotArray({ ...pivot, arrayKey: 'tags', ignoreField: 'id' })],
    },
  };

  @Controller('admin')
  class LibraryRules {
    @Get('catalog')
    root(): unknown {
      return { message: 'catalog' };
    }

    @Post('rgc/rules/:rule')
    @HttpCode(200)
    async check(@Param('rule') name: string, @Body() body: Record<string, unknown> | undefined): Promise<unknown> {
      const checks = fixtures[name];
      if (!checks) throw new NotFoundException();
      await validateRules(body ?? {}, checks);
      return { success: true };
    }
  }

  return [LibraryRules, UsersController, LibraryProducts, ...RESOURCES.map((declared) => resource(runtime, declared))];
}

@Module({})
class CatalogModule {}

export interface CatalogApp<Adapter extends OrmAdapter = MemoryAdapter> {
  app: INestApplication;
  adapter: Adapter;
  runtime: CoreRuntime;
  validator: CatalogValidator;
  /** Lines the server logged: what a client must not see. */
  logs: string[];
}

export interface CatalogAppOptions extends Omit<Partial<CoreRuntimeOptions>, 'adapter'> {
  adapter?: MemoryAdapter;
}

/** The contract's application on the in-memory adapter: same routes, same data, real HTTP. */
export function createCatalogApp(options: CatalogAppOptions = {}): Promise<CatalogApp> {
  return serveCatalog({ ...options, adapter: options.adapter ?? createCatalogAdapter() });
}

/** The same application on any adapter that knows the catalog's models. */
export async function serveCatalog<Adapter extends OrmAdapter>(
  options: CoreRuntimeOptions & { adapter: Adapter },
): Promise<CatalogApp<Adapter>> {
  const { adapter } = options;
  const validator = new CatalogValidator(adapter, catalogRules);
  // The recorded Laravel routes carry no `role.filter` middleware, except the two that set their own mode.
  const settings: CoreRuntimeOptions = { validator, userModel: Users, fieldWriteMode: 'off', ...options };
  const runtime = createCoreRuntime(settings);
  const logs: string[] = [];
  const record = (...values: unknown[]): void => void logs.push(values.map(String).join(' '));
  const logger: LoggerService = { log: () => undefined, warn: record, error: record };
  const module: DynamicModule = { module: CatalogModule, controllers: controllers(runtime) };
  const app = await NestFactory.create(module, { logger });
  useLaravelBodies(app);
  app.useGlobalFilters(new RestExceptionFilter());
  return { app, adapter, runtime, validator, logs };
}
