import { Inject, Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { BaseService, REST_GENERIC_CONFIG, RgcCacheService } from '../index';
import type { RestGenericConfig } from '../index';
import { Category } from './category.entity';

@Injectable()
export class CategoryService extends BaseService<Category> {
  constructor(
    @InjectRepository(Category) repo: Repository<Category>,
    @Inject(REST_GENERIC_CONFIG) config: RestGenericConfig,
    cache: RgcCacheService,
  ) {
    super(repo, config, cache);
  }
}
