// Runs on SQLite in memory; RGC_TEST_DB=postgres|mysql|mssql uses the disposable servers instead.
module.exports = {
  rootDir: '../..',
  roots: ['<rootDir>/test/contract'],
  testRegex: '\\.test\\.ts$',
  moduleFileExtensions: ['js', 'json', 'ts'],
  moduleNameMapper: { '^(\\.{1,2}/.*)\\.js$': '$1' },
  transform: { '^.+\\.ts$': ['ts-jest', { tsconfig: '<rootDir>/test/contract/tsconfig.json' }] },
  testEnvironment: 'node',
  testTimeout: 60000,
};
