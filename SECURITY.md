# Seguridad

## Alcance

La distribución incluye únicamente JavaScript compilado, declaraciones, README,
changelog y licencia. `package:check` rechaza rutas inesperadas, enlaces simbólicos,
archivos sensibles y patrones conocidos de credenciales. Es una comprobación concreta,
no una garantía de detección universal de secretos: revisa también el contenido antes
de publicar. No incluyas `.env`, `.npmrc`, claves ni credenciales en cambios o tarballs.

Mantén autenticación y autorización en la aplicación consumidora. `RolesGuard` lee
`request.user` y no autentica credenciales. `FIELDS_BY_ROLE` restringe determinados
campos de escritura (salvo `fieldWriteMode: 'off'`), no filtra campos de lectura ni impone aislamiento entre tenants.
Los endpoints de relaciones requieren sus propias reglas de autorización.

No hay reglas de validación automáticas: pasa un `validator` a `GenericRestModule`. Un cuerpo con una
lista llega con el escenario `bulk_create`; recházalo o aplica las reglas de `create` a cada elemento.
No expongas modelos completos sin revisar columnas (`HIDDEN`), relaciones, permisos y límites.

`RestExceptionFilter` responde sin SQL ni detalles del driver: regístralo en la aplicación.
`strictRelations` es una lista permitida de relaciones, no un control completo de autorización de
filas; para eso usa `authorization` y `relationAuthorizer`.

## Dependencias

Ejecuta `npm audit` antes de cada release y revisa el árbol de la aplicación consumidora.
Los peers y sus drivers se instalan en esa aplicación; no van empaquetados en el tarball.
No uses `npm audit fix --force` sin evaluar compatibilidad.

La revisión del 21-10-2026 actualizó TypeORM a 0.3.31 y SQLite de pruebas a 6.0.1,
eliminando los avisos altos y críticos del lockfile. Permanecen avisos moderados:

- `sprintf-js` a través de `argparse`/`js-yaml`/cobertura de Jest: herramientas de desarrollo;
  no se distribuyen. Evita procesar configuraciones de cobertura no confiables.
- `uuid` antiguo dentro de `exceljs` 4.4.0: exportación Excel opcional. El aviso afecta
  funciones v3/v5/v6 con buffers, no las llamadas de generación de hojas de esta biblioteca;
  esa delimitación no equivale a declarar segura toda la dependencia. No se fuerza una
  versión mayor de `uuid` incompatible mediante overrides.

La revisión del 24-12-2026 da 0 avisos en `npm audit --omit=dev`, porque la biblioteca no tiene
dependencias propias. El árbol completo da 37 (3 críticos, 8 altos), que afectan a drivers y herramientas
de prueba (`mongodb`, `mssql`/`tedious`, Jest, ESLint) y a peers que instala tu aplicación: `exceljs`
(`unzipper`, `uuid`) y `@nestjs/platform-express` (`multer`, `body-parser`). Revísalos allí.

Avisos: https://github.com/advisories/GHSA-hp3w-g68c-fv3c y
https://github.com/advisories/GHSA-w5hq-g745-h8pq.

## Reportar un problema

Usa el reporte privado de vulnerabilidad de GitHub si está habilitado en
https://github.com/charlietyn/nest-rest-generic-typeorm/security .
Si no está habilitado, solicita un canal privado al mantenedor sin publicar detalles
de explotación, secretos ni datos personales. No se promete un plazo de respuesta
ni un canal privado cuya configuración no se haya comprobado.
