const assert = require('node:assert/strict');
require('reflect-metadata');
const api = require('@charlietyn/nest-rest-typeorm');

for (const name of ['BaseEntity', 'BaseService', 'RestController', 'RestExceptionFilter', 'ResourceService', 'TypeOrmAdapter', 'BelongsToMany', 'useLaravelBodies']) {
  assert.equal(typeof api[name], 'function', name);
}
assert.equal(api.mergeConfig({ cache: { enabled: true } }).cache.enabled, true);
assert.throws(() => require('@charlietyn/nest-rest-typeorm/dist/base/base.service'), { code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' });
for (const dependency of ['exceljs', 'pdfkit']) {
  assert.throws(() => require.resolve(dependency), { code: 'MODULE_NOT_FOUND' });
}
const table = { title: 'x', columns: [], rows: [] };
const { exporter } = api.createCoreRuntime({ adapter: new api.TypeOrmAdapter([]) });
Promise.all([
  assert.rejects(exporter.xlsx(table), /exceljs/),
  assert.rejects(exporter.pdf(table), /pdfkit/),
]).catch(error => { console.error(error); process.exitCode = 1; });
