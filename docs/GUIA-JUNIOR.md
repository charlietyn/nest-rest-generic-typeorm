# Guía para juniors — `nest-rest-generic-typeorm`

Esta guía te lleva desde "no sé qué es esto" hasta "puedo añadir una entidad nueva y
depurar un filtro raro". Está pensada para leerse en orden la primera vez y luego
usarse como referencia.

> **Requisito previo:** lo básico de NestJS (módulos, providers, controladores) y de
> TypeORM (entidad, repositorio, relación). No necesitas saber Laravel.

---

## 1. ¿Qué problema resuelve?

En una API REST normal escribes, **para cada entidad**, el mismo código una y otra vez:
listar con filtros, paginar, ordenar, cargar relaciones, crear, actualizar, borrar,
manejar errores de base de datos, cachear…

Esta librería te da todo eso **heredando de tres clases**. Escribes la entidad, un
servicio de 5 líneas y un controlador de 3 líneas, y obtienes una API REST completa con
un lenguaje de consulta avanzado por query string.

Responde igual que la librería Laravel `rest-generic-class`: mismas rutas, parámetros,
estados y formas JSON. Cuando dudes de cómo *debería* comportarse
algo, el paquete de Laravel es la especificación.

---

## 2. El patrón de tres ficheros

Todo lo que necesitas para exponer una entidad son estos tres ficheros (están en
`src/example/` como referencia viva).

### 2.1 La entidad

```ts
@Entity('products')
export class Product extends BaseEntity {
  static readonly MODEL = 'product';                  // nombre lógico
  static readonly RELATIONS = ['category'] as const;  // whitelist de relaciones

  @PrimaryGeneratedColumn() id!: number;
  @Column() name!: string;
  @Column('decimal', { precision: 10, scale: 2 }) price!: number;
  @Column({ default: 'active' }) status!: string;

  @Column({ name: 'category_id', type: 'int', nullable: true })
  category_id!: number | null;

  @ManyToOne(() => Category, (c) => c.products)
  @JoinColumn({ name: 'category_id' })   // ⚠️ ver "trampa nº 1"
  category!: Category;
}
```

### 2.2 El servicio

```ts
@Injectable()
export class ProductService extends BaseService<Product> {
  constructor(
    @InjectRepository(Product) repo: Repository<Product>,
    @Optional() @Inject(REST_GENERIC_CONFIG) config?: RestGenericConfig,
    @Optional() cache?: RgcCacheService,
  ) {
    super(repo, config ?? DEFAULT_CONFIG, cache);
  }
}
```

`@Optional()` es lo que permite que el servicio funcione **también sin** importar
`GenericRestModule` (cae en `DEFAULT_CONFIG`). No lo quites.

### 2.3 El controlador

```ts
@Controller('products')
export class ProductController extends RestController<Product> {
  constructor(service: ProductService) {
    super(service);
  }
}
```

### 2.4 El módulo

```ts
@Module({
  imports: [TypeOrmModule.forFeature([Product, Category])],
  providers: [ProductService],
  controllers: [ProductController],
})
export class ProductModule {}
```

Y **una sola vez** en la raíz de la app:

```ts
GenericRestModule.forRoot({ config: { cache: { enabled: true, ttl: 60 } } })
```

---

## 3. Configuración por miembros estáticos

El comportamiento de un modelo se declara con **miembros `static` en la entidad** (o con las
mismas opciones en `@RestModel`, que tiene preferencia). Son el equivalente de las constantes del modelo en PHP.

| Static | Para qué sirve | Si no lo pones |
|---|---|---|
| `MODEL` | Nombre lógico. Es la clave raíz del *bulk create* (`{ "product": [...] }`) y el namespace de la caché. | Se usa el nombre de la clase |
| `RELATIONS` | **Whitelist** de relaciones que se pueden cargar, filtrar y ordenar. | Con `strictRelations: true` (por defecto) no podrás usar **ninguna** relación |
| `HIERARCHY_FIELD_ID` | Columna FK auto-referenciada que habilita `?hierarchy=...` | Cualquier petición con `hierarchy` se rechaza |
| `CACHE_INVALIDATES` | Otras entidades cuya versión de caché sube al escribir en esta | La caché de las entidades relacionadas queda obsoleta |
| `FIELD_KEY_UPDATE` | Clave de negocio alternativa a la PK para `update` | Se usa la PK |
| `FIELDS_BY_ROLE` | Mapa rol → campos escribibles. Los demás campos restringidos se descartan; `fieldWriteMode` lo cambia a `strict` (403) u `off` | Todos los campos son escribibles por cualquiera |
| `HIDDEN` | Columnas que nunca se devuelven ni se aceptan en filtros | Se devuelve todo salvo lo marcado `select: false` |

`RELATIONS` **no es una comodidad, es una frontera de seguridad**. Sin ella, un cliente
podría filtrar u ordenar por relaciones que no quieres exponer.

---

## 4. El lenguaje de consulta

Los parámetros viajan por query string o en el body. Cada valor puede llegar como JSON o como objeto
(`oper[and][0]=...`), igual que en Laravel. En código, el tipo es `FilterParams`.

### 4.1 `oper` — filtrado dinámico

Las condiciones son cadenas `"campo|operador|valor"` agrupadas en bloques `and` / `or`.
Los bloques anidan. **Cualquier clave que no sea `and`/`or` es un filtro de relación**
(el equivalente a `whereHas` de Eloquent).

```jsonc
// precio >= 50 Y estado = activo
?oper={"and":["price|>=|50","status|=|active"]}

// rango sobre la MISMA columna (ambos límites se respetan)
?oper={"and":["price|>=|100","price|<=|800"]}

// anidado: activo Y (precio<100 O destacado)
?oper={"and":["status|=|active",{"or":["price|<|100","featured|=|true"]}]}

// filtro por relación
?oper={"category":{"and":["name|=|Phones"]}}

// ruta anidada de relación
?oper={"category":{"parent":{"and":["name|=|Electronics"]}}}
```

**Operadores:** `=`, `!=`, `<`, `>`, `<=`, `>=`, `like`, `not like`, `ilike`,
`not ilike`, `in`, `not in`, `between`, `not between`, `null`, `not null`, `date`,
`not date`, `regexp`, `not regexp`.
Un valor con comas se convierte en array (`status|in|active,pending`).

### 4.2 El resto de parámetros

```jsonc
?relations=["category"]                 // cargar relación
?relations=["category:id,name"]         // cargar solo esos campos
?relations=all                          // todas las de la whitelist
?select=["id","name","price"]
?orderby=[{"price":"desc"},{"category.name":"asc"}]
?pagination={"page":1,"pageSize":20}                        // offset
?pagination={"infinity":true,"pageSize":20,"cursor":"123"}  // keyset
?hierarchy={"filter_mode":"with_descendants","max_depth":3}
```

---

## 5. Cómo viaja una petición por dentro

```
HTTP → RestController → BaseService → núcleo (src/core) → puertos → TypeOrmAdapter → BD
```

1. **`RestController`** lee los parámetros. En una escritura llama al `validator`; el escenario
   sale del endpoint y del cuerpo, nunca de lo que diga el cliente.
2. **`BaseService`** (un `ResourceService` del núcleo) comprueba permisos y campos, usa la caché en
   lecturas y abre la transacción en escrituras.
3. **El núcleo** convierte los parámetros en un plan: columnas, filtros, orden y relaciones ya
   comprobados contra los metadatos. No conoce TypeORM.
4. **El adaptador** (`src/adapter`) ejecuta ese plan con el QueryBuilder. Los valores van siempre como
   parámetros y los nombres salen de `EntityMetadata`.
5. **`RestExceptionFilter`** convierte cualquier error en una respuesta sin SQL.

Los filtros por relación se traducen a `EXISTS`, así que no duplican filas ni rompen la paginación.
Las relaciones se cargan con una consulta por relación, no por fila.

---

## 6. Trampas conocidas (léelas antes de depurar)

### Trampa nº 1 — `@JoinColumn` en relaciones auto-referenciadas

Si declaras una columna FK **y** una relación sin `@JoinColumn`, TypeORM crea una
**segunda** columna FK que nadie rellena, y la relación sale siempre vacía:

```ts
@Column({ name: 'parent_id' }) parent_id!: number | null;
@ManyToOne(() => Category, (c) => c.children)   // ❌ TypeORM crea "parentId"
parent!: Category;
```

```ts
@Column({ name: 'parent_id' }) parent_id!: number | null;
@ManyToOne(() => Category, (c) => c.children)
@JoinColumn({ name: 'parent_id' })              // ✅ ata la relación a tu columna
parent!: Category;
```

Síntoma típico: `HIERARCHY_FIELD_ID` funciona pero `parent`/`children` vienen vacíos.

### Trampa nº 2 — una tabla pivote con atributos no puede ser `@ManyToMany`

TypeORM no deja añadir columnas a esa tabla. Crea una entidad para ella y usa
`@BelongsToMany(() => Tag, { through: () => ProductTag, parentKey: 'product_id', relatedKey: 'tag_id' })`.

### Trampa nº 3 — filtrar ≠ cargar

Filtrar por `category` no garantiza que `category` venga en la respuesta. Si la quieres
en el payload, pídela explícitamente con `?relations=["category"]`.

### Trampa nº 4 — los operadores dependen del dialecto

`ilike`, `regexp` y `date` se traducen distinto en cada motor (`src/adapter/dialects.ts`), y también
cambian el orden de los `NULL` y las mayúsculas en `like`. `npm test` corre sobre **sqlite**: antes de
dar por bueno un cambio del adaptador ejecuta `RGC_TEST_DB=postgres npm run test:contract`.

### Trampa nº 5 — la caché es versionada, no se borra por claves

No hay barrido de claves. Cada modelo tiene un contador de versión; al escribir se sube
y las entradas viejas quedan huérfanas al instante. Por eso funciona con Redis entre
varios procesos. La librería habla en **segundos**; `CacheManagerStore` hace de puente
con los milisegundos de `cache-manager`.

---

## 7. Superficie de endpoints heredada

Heredando de `RestController` obtienes:

```
GET    /recurso                      listar (filtros, orden, paginación, jerarquía)
GET    /recurso/one                  primer registro que cumple el filtro
GET    /recurso/:id                  detalle
POST   /recurso                      crear (uno o varios con {"model":[...]})
POST   /recurso/validate             validar sin persistir
PUT    /recurso/:id                  actualizar (también PATCH)
POST   /recurso/bulk-update          actualizar varios
DELETE /recurso/:id                  borrar
DELETE /recurso/delete-by-id         borrar varios por id
POST   /recurso/:id/restore          restaurar (y /recurso/restore)
DELETE /recurso/:id/force-delete     borrar del todo (y /recurso/force-delete)
GET    /recurso/export-excel         xlsx  (requiere exceljs)
GET    /recurso/export-pdf           pdf   (requiere pdfkit)
```

Y para las relaciones declaradas en la opción `relations` del controlador:

```
GET    /:parent_id/:relation                      listar relacionados
GET    /:parent_id/:relation/export/excel         exportar (y /export/pdf)
GET    /:parent_id/:relation/:related_id          ver uno
POST   /:parent_id/:relation                      crear (y /bulk)
PUT    /:parent_id/:relation/:related_id          actualizar (y /bulk)
DELETE /:parent_id/:relation/:related_id          borrar (y /bulk)
POST   /:parent_id/:relation/attach               asociar (y /attach/bulk, /sync, /toggle)
DELETE /:parent_id/:relation/detach/:related_id   desasociar (y /detach/bulk)
PUT    /:parent_id/:relation/:related_id/pivot    actualizar pivote (y /pivot/bulk)
```

---

## 8. Relaciones y multi-conexión

`RelationService` hace el CRUD de relaciones con lo que lee de los metadatos de TypeORM; en el
controlador solo dices cuáles abrir.

Lo importante: **la entidad relacionada puede vivir en otra conexión**. El módulo registra todos los
`DataSource` y cada modelo usa el que declara su entidad. TypeORM no conoce relaciones entre
conexiones: decláralas con `@CrossConnectionRelation`. Cada conexión tiene su propia transacción;
todas se confirman al final o se deshacen si algo falla antes.

---

## 9. Fronteras de dependencias (importante al tocar código)

- La biblioteca no tiene dependencias de runtime propias.
- NestJS, TypeORM y `@nestjs/typeorm` son **peerDependencies** — nunca los trates como
  propios.
- `exceljs`, `pdfkit` y `cache-manager` son **peers opcionales**: el código debe degradar
  con elegancia si no están instalados. No metas imports duros de estos paquetes en
  rutas que siempre se cargan.
- Todo lo público se reexporta desde `src/index.ts`. Si añades API pública, expórtala ahí.

---

## 10. Comandos del día a día

```bash
npm run build      # tsc → dist/
npm test           # jest sobre sqlite en memoria
npm run test:cov   # con cobertura

npm run test:core                        # el núcleo, sin base de datos
RGC_TEST_DB=postgres npm run test:contract   # el adaptador sobre un motor real
npx jest test/relations.spec.ts          # un fichero
```

Los tests levantan un `DataSource` real de TypeORM contra **sqlite en memoria**, sin
mocks. Eso significa que ejercitan de verdad la traducción de consultas, la jerarquía,
la caché y la seguridad de punta a punta.

---

## 11. Tu primera tarea sugerida

1. Copia `src/example/` a una entidad nueva tuya (por ejemplo `Supplier`).
2. Declara `MODEL` y `RELATIONS`.
3. Levanta la app y prueba:
   `GET /suppliers?oper={"and":["name|like|%a%"]}&pagination={"page":1,"pageSize":5}`
4. Añade una relación, mete su nombre en `RELATIONS` y filtra por ella.
5. Quítala de `RELATIONS` y observa el error: acabas de ver la frontera de seguridad.
6. Escribe un test en `test/` copiando el arranque de `test/base-service.spec.ts`.

Si algo no cuadra, activa `logging: true` en el `DataSource` y mira el SQL: el núcleo decide qué se lee
y `src/adapter/sql-compiler.ts` cómo se escribe.


## Distribucion actual

El paquete es `@charlietyn/nest-rest-typeorm`, para NestJS 11/12. Consulta README.md,
CONTRIBUTING.md y SECURITY.md para compatibilidad, build, release y limites.
class-validator/class-transformer se usan en ejemplos y aplicaciones; no son dependencias runtime de la biblioteca.
