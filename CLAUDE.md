# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

A **publishable npm library** (not an app): generic NestJS base classes — `BaseEntity`, `BaseService<T>`, `RestController<T>` — that give a TypeORM entity a full advanced REST CRUD surface in three small files. It answers like the Laravel package `rest-generic-class`: same routes, parameters, statuses and JSON shapes. When in doubt about intended behavior, the Laravel original is the spec, except where it is unsafe.

## Commands

```bash
npm run build      # tsc -p tsconfig.build.json → dist/ (also runs on prepublishOnly)
npm run lint       # ESLint, no source mutations
npm test           # library, core and adapter tests (SQLite in memory), release simulation
npm run test:core  # the ORM-free core alone
RGC_TEST_DB=postgres npm run test:contract   # adapter on a real engine (also mysql, mssql)

npx jest test/base-service.spec.ts           # a single file
```

`test/*.spec.ts` cover the public API, `test/core` the core with an in-memory adapter, and `test/contract` the adapter over HTTP with the contract's schema. `test/contract/support/database.ts` creates its own `typeorm_*` databases on the engine of `RGC_TEST_DB`: disposable servers only.

## Dependency boundaries (important for changes)

- There are no runtime dependencies. NestJS, TypeORM, `@nestjs/typeorm` are **peerDependencies** — never import them as if owned here.
- `exceljs` and `pdfkit` are **optional** peers. `CacheManagerStore` accepts a structural interface without importing cache-manager. Exports must fail with a clear message when those packages are absent. Don't add hard imports of optional deps into always-loaded paths.
- Everything public is re-exported from `src/index.ts` — anything added to the public API must be exported there.

## Architecture

```
HTTP → RestController → BaseService → core (src/core) → ports → TypeOrmAdapter (src/adapter) → DB
```

- **`src/core`** decides what to read or write: parsing, permissions, scenarios, plans, response shapes, cache. It knows no ORM and is byte-identical in the three `nest-rest-generic-*` libraries. It is authored here: after an edit run `node scripts/core-sync.mjs --write`, then sync the others. See `src/core/README.md`.
- **`src/adapter`** runs complete plans. `connections.ts` registry of data sources; `metadata.ts` model definitions from `EntityMetadata`; `sql-compiler.ts` filters and order as SQL with bound values and names taken only from metadata; `reads.ts`, `writes.ts`, `transactions.ts` the ports; `dialects.ts`, `values.ts` what differs between engines.
- **`src/base`, `src/module`, `src/config`, `src/cache`, `src/http`, `src/security`** are the NestJS surface. `GenericRestModule` builds one runtime and registers every data source of the application; a service without the module gets one shared per data source.

Rules when editing the adapter:

- Values travel as parameters, never inside SQL text. A client alias never reaches a statement.
- Relation filters are `EXISTS`, and relations load with one query per relation: the count of statements must not grow with the rows (`test/contract/query-count.test.ts`).
- SQL Server takes 2100 parameters per statement: keep batches.
- Writes go through TypeORM's builders so that listeners and subscribers run.
- Each connection has its own transaction. Cache is dropped after the commit.

### `src/example/`

Product and Category, the three-file pattern. Not part of the package.

## Packaging and release

Public name: `@charlietyn/nest-rest-typeorm`. Use Node 24.9+ for Jest with Nest 12.
`npm run check`, `npm test`, `npm run build`, and `npm run test:package` validate the package.
`npm run release -- --dry-run` requires clean, synchronized Git. Only explicit real release publishes.
See CONTRIBUTING.md and SECURITY.md. Never publish during ordinary maintenance.
