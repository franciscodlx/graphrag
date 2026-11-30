import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    environment: 'node',
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      // Adaptadores de I/O real: se cubren con el test de integración contra Postgres y la demo.
      exclude: [
        'src/main/**',
        'src/infrastructure/persistence/postgres/**',
        'src/infrastructure/llm/claude-*.ts',
        'src/infrastructure/embeddings/**',
        'src/infrastructure/logging/**',
      ],
      thresholds: { lines: 80, functions: 80, branches: 70 },
    },
  },
});
