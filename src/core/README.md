# Shared REST core

The contract of `rest-generic-class` (Laravel) for NestJS, without any ORM. The three libraries
(`typeorm`, `mikroorm`, `sequelize`) carry a byte-identical copy of this folder and add one adapter.

```
request ─► RestController ─► ResourceService / RelationService ─► ports ─► adapter ─► ORM
             scenario,         parses, authorises, plans,          OrmAdapter
             abilities         shapes and serialises
```

The core decides *what* to read or write. The adapter only runs complete plans.

## Keeping the copies identical

The core is authored in `nest-rest-generic-typeorm`.

| Command | Effect |
| --- | --- |
| `node scripts/core-sync.mjs --check` | Fails when `src/core` differs from `core.lock.json`. Run it in CI. |
| `node scripts/core-sync.mjs --to ../nest-rest-generic-mikroorm` | Copies the core, the script and the lock. Refuses to overwrite edits made in the target. |
| `node scripts/core-sync.mjs --write` | Refreshes the lock after an edit, in the authoring library only. |

Imports end in `.js`, so the same files compile as CommonJS and as native ESM. Jest needs one mapping to
run them from source: `moduleNameMapper: { '^(\\.{1,2}/.*)\\.js$': '$1' }`.

## Using it

```ts
@RestModel({ relations: ['category', 'tags'], hidden: ['internal_code'], softDelete: 'deleted_at' })
class Product { /* the ORM's own mapping */ }

const runtime = createCoreRuntime({ adapter, validator, userModel: User });

@Controller('products')
class ProductsController extends RestController {
  constructor() {
    super(new ResourceService(runtime, Product), {
      relations: { reviews: {}, tags: { writes: 'links', pivotColumns: ['position'] } },
    });
  }
}

useLaravelBodies(app); // before init() or listen()
app.useGlobalFilters(new RestExceptionFilter({ driverError: (error) => adapter.driverError?.(error) ?? null }));
```

- **`useLaravelBodies(app)`** makes a malformed, scalar or `null` JSON body answer 406 after the guards, as
  Laravel. Without it Nest answers 400 before them. It replaces the JSON parser: pass it your `limit`. Express only.
- **Create one runtime per application.** It holds the cache, the parser and the planners.
- **Relations are closed by default.** `relations` in `@RestModel` lists what a client may load, filter and
  sort by; `relations` in the controller lists what has its own endpoints.
- **`writes: 'links'`** makes `POST` and `DELETE` on a many-to-many relation attach and detach. By default they
  create and delete the related record, as the routes generated for Laravel do. `/attach`, `/sync`, `/toggle`,
  `/detach` and `/pivot` exist in both cases.
- **Limits of a read** (`config.filtering`). `maxRelationDepth` (5) bounds each path in `relations`, wherever it
  is requested; a deeper one answers 400 before any query. In relation endpoints the relation of the route
  does not count. `maxPageSize` (`null`: no limit) bounds the rows of a list or export. Asking for a larger
  page, or for an unpaginated list, tree or export with more rows, answers 400: rows are never cut in silence.
  A model whose own page size is larger uses the limit. It does not count the rows of loaded relations.
- **`reparent: true`** lets an update move a record to another parent. Off by default.
- **Validation** is a `RequestValidator`. Its `scenario` comes from the handler, never from the request.
  A list in a create body arrives as `bulk_create`: refuse a scenario you have no rules for, or
  apply those of `create` to every item; never let it through.
  `parent` carries the model and id of the parent in relation routes. `DatabaseRules` has the database rules.
- **Permissions**: `requiredAbilities(handler, request)` tells a guard what a request needs, and
  `listAbilities(Controller, relations)` what a controller can ask for.
- **`fieldsByRole`** protects a model as soon as it declares it: fields the caller's roles do not hold are
  dropped (`silent`) before validation and again before the write, in lists and relation routes too.
  `fieldWriteMode` (service first, then runtime) changes that: `strict` answers 403, `off` disables it.
- **`@UserRelationRoutes('skills')`** adds `/users/skills`, whose parent is the caller. It needs `userModel`.
  Its paths must be registered before `:id`: do not redeclare parameterised routes in that class.
- **Composite keys** are addressed in full: `/prices/1,EUR`, in key order, or an object with every key column
  in a body. Part of a key is a 400.
- **`qualifiedName`** is the name quoted where Laravel shows a class path. Default: the class name.
- **`requestContext`** supplies identity, tenant and channel. The default never trusts a tenant header.

## Writing an adapter

Implement `OrmAdapter` (`ports.ts`). `test/core/support/memory-adapter.ts`, in the authoring library, is a
small complete example.

| Port | Methods |
| --- | --- |
| `metadata` | `describe(ref)` |
| `connections` | `describe(name)` |
| `reads` | `find(plan)`, `count(model, where)`, `aggregate(model, metrics, where)` |
| `writes` | `insert`, `update`, `softDelete`, `restore`, `delete` |
| `pivots` | `links`, `attach`, `detach`, `update` |
| `transactions` | `run(connection, work, parent?)` |
| `driverError` | optional: recognises the ORM's own error classes |

### Metadata

- Build each definition with `defineModel(source, resolve)` and **cache it**: `describe` is synchronous, runs
  many times per request and must return the same object every time.
- Column names are contract names, what clients send. Map them to properties or fields inside the adapter.
- Every relation reads the same way: rows of `target` whose `foreignKey` equals the parent's `localKey`,
  through `pivot` for many-to-many. For `belongsTo`, `localKey` is the foreign key column.
- Declare the extra pivot columns in `pivot.columns`. They are returned under `pivot.outputKey`.
- Report real column types: they decide how filter values are converted and how dates are written.

### Reads

- **Add nothing.** A plan already excludes trashed rows and includes every constraint. Turn off the ORM's
  default scopes, global filters, eager relations and soft-delete handling.
- **Never put a name or a value in SQL text.** Column names come resolved from the metadata: quote them as
  identifiers. Bind every value, JSON path segments included.
- Return plain rows keyed by `as`, not entities. Loading a relation must not depend on an identity map.
- `RelationNode` is an `EXISTS`. Its `where` is complete, soft delete included. A relation may point to its own
  table: use a fresh alias per level.
- `KeySetNode` is `column IN (...)`. The core sends batches of `relations.batchSize` when loading and up to
  `crossConnection.maxKeys` when filtering, never above `maxParameters`; report that limit truthfully.
- `ilike` ignores case on every dialect; `ilikeUnaccent` ignores accents too. The core
  already refuses `regexp` where the dialect lacks it; refuse anything else you cannot run with `badRequest(...)`.
- `RelationOrder` is a correlated scalar subquery limited to one row. A join would repeat parents.
- Leave null ordering to the database.
- `RelationMetric` is a correlated aggregate; `aggregate` always returns one row. Return `sum`, `avg` and
  decimals as the driver gives them: the core formats them.
- Return `datetime` values with all their digits, as text if the driver truncates to milliseconds. Cursors
  compare them, and a lost digit skips or repeats rows.

### Writes, pivots and transactions

- `insert`, `update` and `restore` return the complete stored row, database defaults included.
- A `key` holds every column of the primary key. Use all of them in the `WHERE`.
- `delete` is physical, also for soft-deletable models.
- Pivot methods run on `pivot.connection`, always add `pivot.constraints`, and return the number of links
  they changed.
- Use the `tx` you receive. A call that ignores it escapes the rollback.
- Run `afterCommit` callbacks after the **outermost** commit, once, and never after a rollback. `CommitQueue`
  does it. The cache is invalidated there: doing it earlier lets another request cache the old rows.
- Let driver errors through. `RestExceptionFilter` turns them into Laravel's envelope without driver detail.

## Several connections

A relation may live on another connection: declare it with `@CrossConnectionRelation`. The core

- loads it in batches of keys, one query per relation and batch;
- filters by it through a set of keys resolved first, so counts and pages stay correct. Past the limit the
  request is a 400: a set is never truncated;
- answers 400 to sorting and aggregates across connections, which no database can do on its own.

Each connection has its own transaction. With two connections in one operation, a failure while committing the
second can leave the first committed. Two reads on different connections are not one snapshot. **There is no
distributed atomicity.**

## Differences from Laravel, on purpose

- Hidden columns are a 400 in filters, sorting and aggregates, whatever their case. In `select` and in the
  column list of a relation they are left out.
- Names from the request are resolved against the metadata before anything else. None reaches SQL or calls a
  method. Export templates cannot be chosen by the client.
- Database errors keep the status and the code; the table, the constraint and the value stay in the log.
- `idsExist` needs every id to exist, and existence is never cached.
- `sync` always answers lists, bulk attach answers the ids it attached, and undeclared pivot columns are ignored.
- `soft_delete` is accepted and has no effect, as in Laravel.
- Formulas in exported cells are written as text.

## Not covered

Eloquent's multi-table inheritance (`PARENT`), `morphTo` and `through` relations, and Blade templates for PDF:
replace `ExportRenderer` to use your own. `405` answers need Express; other servers answer `404`.
