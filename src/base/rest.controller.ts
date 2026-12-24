import { RestController as CoreRestController } from '../core/index';
import type { BaseService } from './base.service';
import type { ResourceService, RestControllerOptions } from '../core/index';

/**
 * Every REST endpoint of an entity. Extend it with `@Controller('products')` and
 * list the relations to serve under `/:parent_id/:relation`:
 *
 *   constructor(service: ProductService) {
 *     super(service, { relations: { reviews: {}, tags: { pivotColumns: ['position'] } } });
 *   }
 */
export abstract class RestController<T extends object = object> extends CoreRestController {
  /**
   * Replaced by the `relations` option. Declared so that a controller that still
   * sets them fails to compile instead of losing its relation routes in silence.
   */
  declare protected readonly oneToManyConfig?: undefined;
  declare protected readonly manyToManyConfig?: undefined;

  constructor(service: BaseService<T> | ResourceService, options: RestControllerOptions = {}) {
    super(service, options);
  }
}
