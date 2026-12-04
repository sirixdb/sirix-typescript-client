/** @type {import('jest').Config} */
module.exports = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  moduleFileExtensions: ['ts', 'js'],
  collectCoverage: true,
  coverageDirectory: 'coverage',
  collectCoverageFrom: [
    'src/**/*.ts',
    '!src/**/*.d.ts',
    'index.ts',
  ],
  // Anchored at the project root on purpose. An unanchored
  // `**/__tests__/**` also matches the copy of the project that Stryker
  // places under `.stryker-tmp/`, so the suite would find and run a second
  // copy of itself. Anchoring excludes that copy here while still matching
  // inside the sandbox, where the sandbox itself is the root.
  testMatch: ['<rootDir>/__tests__/**/*.test.ts'],
  // Live tests need a server; `npm run test:live` selects them explicitly.
  testPathIgnorePatterns: ['/node_modules/', '/__tests__/live/'],
  // Every suite starts real HTTP servers, so oversubscribing the machine buys
  // little and costs memory. Two workers keep the whole suite under half a
  // minute without competing with whatever else is running.
  maxWorkers: 2,
};
