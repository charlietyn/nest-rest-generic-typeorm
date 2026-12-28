# @charlietyn/nest-rest-typeorm

Biblioteca reutilizable de CRUD REST para **NestJS 11/12 y TypeORM**. Proporciona
entidades base, servicios y controladores heredables sin abrir conexiones ni arrancar
servidores al importarse. Responde como la biblioteca Laravel
`rest-generic-class`: mismas rutas, parámetros, estados HTTP y formas JSON.

## Características

- PostgreSQL, MySQL y SQL Server; SQLite para pruebas. MongoDB no está soportado.
- Varias conexiones: relaciones, filtros y escrituras entre bases de datos distintas.
- Filtros AND/OR y de relaciones, selección de columnas y ordenación.
- Relaciones permitidas por `RELATIONS`, paginación por offset/cursor y jerarquías.
- CRUD individual y por lotes; relaciones uno-a-muchos y muchos-a-muchos.
- Caché opcional con versiones y adaptadores asíncronos.
- Roles, restricciones de escritura por campo y traducción de errores de BD.
- Exportación Excel/PDF opcional con `exceljs` y `pdfkit`.

## Cómo funciona

El núcleo decide qué leer o escribir; el adaptador convierte cada plan en SQL con TypeORM. Las relaciones se
cargan por lotes, nunca una consulta por fila.

```mermaid
flowchart LR
    C["Cliente HTTP"] --> RC["Tu controlador<br/>extends RestController"]
    RC --> CORE
    subgraph CORE["src/core · el contrato"]
        RS["ResourceService<br/>RelationService"]
    end
    CORE -- "planes" --> AD["TypeOrmAdapter<br/>src/adapter"]
    AD --> ORM["TypeORM"] --> DB[("PostgreSQL<br/>MySQL<br/>SQL Server")]
    DB -. "filas" .-> CORE

    classDef own fill:#d1fae5,stroke:#059669,color:#064e3b
    classDef lib fill:#e0e7ff,stroke:#4f46e5,color:#1e1b4b
    class RC own
    class RS,AD lib
```

Una escritura y sus relaciones comparten transacción, y la caché se invalida después del commit:

```mermaid
sequenceDiagram
    participant C as Cliente
    participant K as Núcleo
    participant A as Adaptador
    participant D as Base de datos
    C->>K: POST /products
    K->>K: valida y descarta columnas no permitidas
    K->>A: plan de la escritura
    A->>D: BEGIN
    A->>D: INSERT
    A->>D: enlaces de las relaciones
    A->>D: COMMIT
    A-->>K: fila guardada
    K->>K: invalida la caché
    K-->>C: 200 · JSON
```

`src/core` se escribe en este repositorio y se copia, idéntico, en
[nest-rest-generic-mikroorm](https://github.com/charlietyn/nest-rest-generic-mikroorm) y
[nest-rest-generic-sequelize](https://github.com/charlietyn/nest-rest-generic-sequelize).

## Compatibilidad

| Componente | Requisito |
|---|---|
| Node.js de consumidores | 22.12 o posterior; LTS recomendado |
| NestJS common/core | 11.x o 12.x, ambos de la misma major |
| TypeORM | ^0.3.31 |
| @nestjs/typeorm | 11.x para Nest 11, 12.x para Nest 12; opcional si inyectas repositorios manualmente |
| reflect-metadata / rxjs | ^0.2.2 / ^7.8.2 |
| Desarrollo y Jest con Nest 12 | Node.js 24.9+; npm test activa VM modules |
| TypeScript | Compilado y probado con 5.9; declaraciones incluidas |

Se distribuye CommonJS, consumible desde `require` o `import` de Node moderno,
incluso con los peers ESM de NestJS 12. No hay dos runtimes ni compilación dual.
Si una plataforma desactiva `require(esm)`, debes habilitarlo siguiendo sus instrucciones.
NestJS 9/10 y Node.js 20 quedan fuera del contrato de este paquete scoped.

## Instalación

```sh
npm install @charlietyn/nest-rest-typeorm @nestjs/common@12 @nestjs/core@12 @nestjs/typeorm@12 typeorm@^0.3.31 reflect-metadata rxjs
# Con NestJS 11, usa @11 para los tres paquetes @nestjs anteriores.
# Instala también el driver de tu aplicación, por ejemplo PostgreSQL:
npm install pg
```

Para probar un cambio sin publicarlo, genera un `.tgz` con `npm pack` e instálalo con
`npm install /ruta/al/paquete.tgz`.

## Inicio rápido

Activa `experimentalDecorators` y `emitDecoratorMetadata` en tu aplicación.
Ejemplo autocontenido en `products.module.ts`:

```typescript
import 'reflect-metadata';
import { Controller, Inject, Injectable, Module, Optional } from '@nestjs/common';
import { InjectRepository, TypeOrmModule } from '@nestjs/typeorm';
import { Column, Entity, PrimaryGeneratedColumn, Repository } from 'typeorm';
import {
  BaseEntity, BaseService, RestController, DEFAULT_CONFIG,
  REST_GENERIC_CONFIG, RgcCacheService, type RestGenericConfig,
} from '@charlietyn/nest-rest-typeorm';

@Entity('products')
export class Product extends BaseEntity {
  static readonly MODEL = 'product';
  @PrimaryGeneratedColumn() id!: number;
  @Column() name!: string;
  @Column('float') price!: number;
}

@Injectable()
export class ProductService extends BaseService<Product> {
  constructor(
    @InjectRepository(Product) repo: Repository<Product>,
    @Optional() @Inject(REST_GENERIC_CONFIG) config?: RestGenericConfig,
    @Optional() @Inject(RgcCacheService) cache?: RgcCacheService,
  ) { super(repo, config ?? DEFAULT_CONFIG, cache); }
}

@Controller('products')
export class ProductController extends RestController<Product> {
  constructor(service: ProductService) { super(service); }
}

@Module({
  imports: [TypeOrmModule.forFeature([Product])],
  providers: [ProductService], controllers: [ProductController],
  exports: [ProductService],
})
export class ProductsModule {}
```

En el módulo raíz de tu aplicación:

```typescript
import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { GenericRestModule } from '@charlietyn/nest-rest-typeorm';
import { ProductsModule } from './products.module';

@Module({
  imports: [
    TypeOrmModule.forRoot({
      type: 'postgres', url: process.env.DATABASE_URL,
      autoLoadEntities: true, synchronize: false,
    }),
    GenericRestModule.forRoot({ config: { cache: { enabled: true } } }),
    ProductsModule,
  ],
})
export class AppModule {}
```

Tu aplicación valida `DATABASE_URL`, crea tablas con migraciones y arranca Nest.
La biblioteca no exige variables de entorno. Declara constructores explícitos y repite
sus decoradores `@Optional()` en subclases: NestJS 12 no hereda esos marcadores.

```typescript
await productService.create({ name: 'Libro', price: 20 });
await productService.list({
  oper: { and: ['price|>=|10', 'price|<=|50'] },
  orderby: [{ price: 'asc' }], pagination: { page: 1, pageSize: 20 },
});
await productService.update(1, { price: 25 });
await productService.show(1);
```

Prepara la aplicación en `main.ts`:

```typescript
const app = await NestFactory.create(AppModule);
useLaravelBodies(app);                          // JSON malformado: 406, como Laravel
app.useGlobalFilters(new RestExceptionFilter()); // errores sin SQL ni detalles del driver
await app.listen(3000);
```

El controlador ofrece, bajo `/products`: GET y POST; GET `/one`, `/export-excel`, `/export-pdf`;
POST `/validate`, `/bulk-update`, `/restore`; DELETE `/delete-by-id`, `/force-delete`; y GET, PUT,
PATCH, DELETE `/:id`, más POST `/:id/restore` y DELETE `/:id/force-delete`.
Los parámetros complejos de query se envían como JSON codificado para la URL.
Más ejemplos: [referencia de consultas](docs/QUERY-REFERENCE.md) y `src/example`.

## Configuración

```typescript
GenericRestModule.forRoot({
  config: {
    filtering: { maxDepth: 5, maxConditions: 100, strictRelations: true },
    cache: { enabled: false, ttl: 60, ttlByMethod: { get_one: 30 } },
  },
});
```

`RestGenericConfigInput` admite bloques parciales. `mergeConfig()` combina con
`DEFAULT_CONFIG`: reemplaza arrays y combina `ttlByMethod` por clave. TTL está en segundos.
El store predeterminado vive en memoria, local a cada proceso. Para compartir caché,
pasa `cacheStore: new CacheManagerStore(cacheManager)` o un `RgcCacheStore` propio.
La aplicación configura e inyecta ese backend.

Las entidades pueden declarar `MODEL`, `RELATIONS`, `HIDDEN`, `AGGREGATES`, `HIERARCHY_FIELD_ID`,
`CACHE_INVALIDATES`, `FIELD_KEY_UPDATE` y `FIELDS_BY_ROLE`, o las mismas opciones con `@RestModel`,
que tiene preferencia. Los campos de `FIELDS_BY_ROLE` que el usuario no puede escribir se descartan;
`fieldWriteMode: 'strict'` responde 403 y solo un `'off'` explícito desactiva la protección.

`filtering.maxRelationDepth` (5) limita los niveles de cada ruta de `relations`; una más profunda responde
400 sin consultar la base de datos. `filtering.maxPageSize` (sin límite por defecto) limita las filas de un
listado o exportación, con o sin paginación. Pedir más responde 400: nunca se recortan filas en silencio.

`forRoot()` y `forRootAsync()` aceptan también `validator`, `authorization`, `relationAuthorizer`,
`fieldAuthorizer`, `requestContext`, `fieldWriteMode`, `exporter`, `instrumentation` y `userModel`.

### Relaciones

`RELATIONS` limita lo que un cliente puede cargar, filtrar u ordenar. Las rutas
`/:parent_id/:relation` se abren una a una en el controlador:

```typescript
super(service, { relations: { reviews: {}, tags: { writes: 'links', pivotColumns: ['position'] } } });
```

Las relaciones se leen de los metadatos de TypeORM. Una tabla pivote con atributos necesita su
propia entidad, porque `@ManyToMany` no los admite:

```typescript
@BelongsToMany(() => Tag, { through: () => ProductTag, parentKey: 'product_id', relatedKey: 'tag_id' })
tags!: Tag[];
```

### Varias conexiones

El módulo encuentra todos los `DataSource` de la aplicación. Cada modelo usa el que declara su
entidad; si lo declaran varios, elige con `@RestModel({ connection: 'nombre' })`. Una relación con
otra base de datos se declara así y se carga por lotes, sin una consulta por fila:

```typescript
@CrossConnectionRelation({ kind: 'hasMany', target: () => Note, localKey: 'id', foreignKey: 'owner_id' })
notes!: Note[];
```

### Validación

`validator` recibe `{ model, scenario, payload, parent }` antes de cada escritura. **Un cuerpo con una
lista llega como `bulk_create`, aunque el cliente no lo pida**: rechaza los escenarios sin reglas o
aplica las de `create` a cada elemento.

## API pública

Importa siempre desde `@charlietyn/nest-rest-typeorm`; las subrutas internas están cerradas.

| Área | Exportaciones principales |
|---|---|
| Base | BaseEntity, BaseService, RestController, ExportData |
| Módulo y configuración | GenericRestModule, REST_GENERIC_CONFIG, RGC_CACHE_STORE, RGC_RUNTIME, DEFAULT_CONFIG, mergeConfig, RestGenericConfig, RestGenericConfigInput |
| Modelos | RestModel, CrossConnectionRelation, BelongsToMany |
| Caché | RgcCacheService, RgcCacheStore, InMemoryCacheStore, CacheManagerStore |
| HTTP | RestExceptionFilter, useLaravelBodies, injectParams, Roles, RolesGuard, REST_ENDPOINTS |
| Adaptador | TypeOrmAdapter, TypeOrmConnections, connectionName |
| Núcleo | ResourceService, RelationService, createCoreRuntime, RequestValidator, DatabaseRules, FilterParams, SYSTEM_CONTEXT y el resto de `src/core` |

Firmas completas: [src/index.ts](src/index.ts).

## Errores y límites

Los errores de consulta son excepciones HTTP de Nest; `show()` responde 404 si falta la fila.
`RestExceptionFilter` traduce los errores de la base de datos a 409 o 422 sin mostrar SQL.

`exceljs`/`pdfkit` se cargan al exportar; si faltan, el error explica qué instalar y el
CRUD sigue disponible. Sin `validator` no se validan reglas, solo tipos de columna.

- Las escrituras de una petición van en una transacción por conexión. No hay transacciones
  distribuidas: si falla el commit de la segunda conexión, la primera ya está confirmada.
- Las exportaciones de relaciones no pasan por el `exportData` que sobrescriba un servicio.
- Declara en la entidad los valores por defecto de la base de datos si usas SQLite: TypeORM escribe
  `NULL` en las columnas que faltan.
- MySQL y SQL Server ordenan los `NULL` primero al ascender, PostgreSQL al final; `like` distingue
  mayúsculas según la colación. SQL Server rechaza `regexp` con 400.
- `mongodb` se rechaza al registrar la conexión: el driver de TypeORM no ofrece el QueryBuilder que
  usa el adaptador.
- Los incrementos de caché no son atómicos entre procesos.

## Migración desde la versión anterior

| Antes | Ahora |
|---|---|
| `list_all` / `listAll`, `get_one` | `list(params, contexto?)`, `getOne(params, contexto?)` |
| `update(datos, id)`, `show(params, id)` | `update(id, datos)`, `show(id, params)` |
| `oneToManyConfig`, `manyToManyConfig` | Opción `relations` del controlador; las claves salen de TypeORM |
| `RelationManager` | `RelationService` |
| `TypeormQueryTranslator`, `HierarchyEngine`, `DatabaseErrorParser`, `ExportService` | Núcleo y `TypeOrmAdapter`; ya no se usan directamente |
| `registerDataSource` | Lo hace el módulo |
| GET `/get/one` | GET `/one` |
| PUT `/update/multiple` | POST `/bulk-update` |
| DELETE `/delete/by-id` | DELETE `/delete-by-id` |
| GET `/export/data` | GET `/export-excel`, `/export-pdf` |
| `actionValidate()` | `validator` del módulo |

Un controlador que conserve `oneToManyConfig` no compila, para que sus rutas no desaparezcan en
silencio. Quien sobrescribía `list_all` para acotar resultados debe sobrescribir `list`.

Consulta [SECURITY.md](SECURITY.md) para límites de autorización y dependencias.

## Build y pruebas

```sh
npm ci
npm run check          # hash del núcleo, ESLint y tipos de código, ejemplos y tests
npm test               # biblioteca, núcleo, adaptador sobre SQLite y release simulado
RGC_TEST_DB=postgres npm run test:contract   # también mysql y mssql, en servidores desechables
npm run build          # limpia dist y genera JS + .d.ts con tsc
npm run package:check  # inspección de npm pack --dry-run
npm run test:package   # instalación aislada, CJS/ESM, tipos y HTTP
npm pack               # tarball con build previo
```

No se empaquetan NestJS/TypeORM. Solo se distribuyen JavaScript compilado, declaraciones,
README, changelog y licencia. Fuentes, ejemplos, tests, mapas y configuración local
quedan fuera mediante `files` y la inspección del contenido.

## Publicación

```sh
npm run release                 # publica la versión actual de package.json
npm run release -- patch        # corrección compatible
npm run release -- minor        # funcionalidad compatible
npm run release -- major        # cambio incompatible
npm run release -- --dry-run    # verifica sin versionar, publicar ni hacer push
```

Exige Git limpio, upstream sincronizado, validaciones correctas y versión/tag inéditos.
El release real requiere autenticación y permiso NPM sobre `@charlietyn`, crea commit/tag,
publica el tarball inspeccionado y sincroniza Git. Si NPM publica pero falla el push,
informa que el paquete ya existe y no vuelve a publicarlo. CI únicamente valida.
Recuperación, SemVer y OIDC: [CONTRIBUTING.md](CONTRIBUTING.md).

## Contribuciones y licencia

Lee [CONTRIBUTING.md](CONTRIBUTING.md), [CHANGELOG.md](CHANGELOG.md) y [SECURITY.md](SECURITY.md).
Se conserva **MIT © Charlietyn**, ya declarada por el proyecto; ver [LICENSE](LICENSE).
