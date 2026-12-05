import { configDefaults, defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    exclude: [...configDefaults.exclude, 'dist/**', 'examples/**'],
    setupFiles: ['./tests/console-output.ts'],
    // Measured only by `test:coverage`. The thresholds are floors a few points
    // below the measured coverage, so a refactor that deletes covered code passes.
    coverage: {
      provider: 'v8',
      include: ['src/core/**'],
      reporter: ['text-summary'],
      thresholds: { branches: 90, lines: 95 },
    },
  },
});
