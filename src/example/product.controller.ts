import { Controller } from '@nestjs/common';
import { RestController } from '../index';
import { CategoryService } from './category.service';
import { Category } from './category.entity';
import { Product } from './product.entity';
import { ProductService } from './product.service';

@Controller('products')
export class ProductController extends RestController<Product> {
  constructor(service: ProductService) {
    super(service);
  }
}

/** Also serves the products of a category under `/categories/:parent_id/products`. */
@Controller('categories')
export class CategoryController extends RestController<Category> {
  constructor(service: CategoryService) {
    super(service, { relations: { products: {} } });
  }
}
