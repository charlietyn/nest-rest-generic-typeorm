// The core is written with `.js` import specifiers so that it also compiles as native ESM.
module.exports = {
  rootDir: '../..',
  roots: ['<rootDir>/test/core'],
  testRegex: '\\.test\\.ts$',
  moduleFileExtensions: ['js', 'json', 'ts'],
  moduleNameMapper: { '^(\\.{1,2}/.*)\\.js$': '$1' },
  transform: { '^.+\\.ts$': ['ts-jest', { tsconfig: '<rootDir>/test/core/tsconfig.json' }] },
  testEnvironment: 'node',
};
