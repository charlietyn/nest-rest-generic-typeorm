# Changelog

Este archivo registra cambios reales.

## 2.0.0

Primera versión estable del contrato 2.x. Respecto a la 1.x, reúne los cambios de las dos candidatas de abajo,
que no se publicaron en npm.

## 2.0.0-rc.2 (sin publicar)

- Una ruta que no existe responde 404, y no 405, aunque la aplicación monte un middleware en todas las rutas
  (`*`) con un método. Las rutas que existen con otros verbos siguen respondiendo 405.

## 2.0.0-rc.1 (sin publicar)

### Cambios incompatibles

La biblioteca responde ahora como `rest-generic-class` de Laravel. La tabla de equivalencias está en
README.md, sección «Migración desde la versión anterior».

- El núcleo compartido (`src/core`) y un adaptador TypeORM sustituyen a `TypeormQueryTranslator`,
  `RelationManager`, `HierarchyEngine`, `DatabaseErrorParser`, `ExportService` y `field-access`.
- Cambian rutas (`/one`, `/bulk-update`, `/delete-by-id`, `/export-excel`, `/export-pdf`), estados y errores.
- `BaseService`: `list`, `getOne`, `show(id, params)`, `update(id, datos)`; se retiran `list_all` y sus alias.
- `oneToManyConfig` y `manyToManyConfig` pasan a la opción `relations` del controlador.
- `FIELDS_BY_ROLE` se aplica también en listas y rutas de relaciones, antes de validar; `fieldWriteMode` elige `strict` u `off`.
- Las claves e identificadores de tipo incorrecto se rechazan en lugar de convertirse.

### Añadido

- Varias conexiones con relaciones, filtros y transacciones entre ellas; `@CrossConnectionRelation`.
- Límite de profundidad al cargar relaciones (`maxRelationDepth`, 5) y `maxPageSize` opcional.
- `@BelongsToMany` para tablas pivote con atributos; claves compuestas; agregados; borrado suave y restauración.
- `GenericRestModule.forRootAsync`, `RestExceptionFilter`, `useLaravelBodies`, `HIDDEN`, `AGGREGATES`.
- Probado sobre PostgreSQL, MySQL, SQL Server y SQLite. MongoDB se rechaza con un error claro.

### Distribución

- Nombre público `@charlietyn/nest-rest-typeorm`.
- Soporte objetivo NestJS 11 y 12, TypeORM 0.3.31+, Node.js 22.12+.
- CommonJS con declaraciones TypeScript y acceso desde ESM; exportación raíz explícita.
- Build limpio, lint sin mutaciones, tipos estrictos y pruebas del tarball independiente.
- Release local con SemVer, dry-run, controles de Git/NPM y recuperación explícita de errores.
- CI de compatibilidad y documentación de contribución y seguridad.
- Licencia MIT existente incorporada como archivo distribuible.

### Correcciones

- `injectParams()` admite el getter sin setter de `req.query` en Express 5 (NestJS 11/12).

- `GenericRestModule.forRoot()` acepta configuración parcial de `cache` y `filtering`,
  como ya admitía `mergeConfig()` en ejecución.

### Migración desde el nombre sin scope

- Sustituir imports `nest-rest-generic-typeorm` por `@charlietyn/nest-rest-typeorm`.
- NestJS 9/10 y Node antiguos quedan fuera del contrato de compatibilidad de este paquete.
- Las importaciones profundas `.../dist/...` quedan cerradas; usar la API raíz.
- `class-validator` y `class-transformer` solo los necesitan las aplicaciones que
  opten por DTOs y `ValidationPipe`; no son dependencias de ejecución de esta biblioteca.
