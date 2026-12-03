/** @type {import('jest').Config} */
module.exports = {
  rootDir: '.',
  // src/ holds the project's tests; ../../.harness/work/*/tests holds temporary harness task tests
  roots: ['<rootDir>/src', '<rootDir>/../../.harness/work'],
  testRegex: '\.spec\.ts$',
  moduleFileExtensions: ['js', 'json', 'ts'],
  transform: { '^.+\.ts$': ['ts-jest', { tsconfig: '<rootDir>/tsconfig.spec.json' }] },
  // harness tests live outside apps/api: resolve their imports from the API's node_modules
  moduleDirectories: ['node_modules', '<rootDir>/node_modules'],
  testPathIgnorePatterns: ['/node_modules/', '/dist/', '[\\/]\.harness[\\/]wt[\\/]', '[\\/]\.harness[\\/]work[\\/][^\\/]+[\\/]e2e[\\/]'],
  modulePathIgnorePatterns: ['<rootDir>/dist/'],
  testEnvironment: 'node',
};
