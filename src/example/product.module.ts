import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Category } from './category.entity';
import { CategoryService } from './category.service';
import { CategoryController, ProductController } from './product.controller';
import { Product } from './product.entity';
import { ProductService } from './product.service';

/** Import `GenericRestModule.forRoot()` once, at the root of the application. */
@Module({
  imports: [TypeOrmModule.forFeature([Product, Category])],
  providers: [ProductService, CategoryService],
  controllers: [ProductController, CategoryController],
  exports: [ProductService, CategoryService],
})
export class ProductModule {}
