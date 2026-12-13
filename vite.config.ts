import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: { '/api': 'http://localhost:3001' },
  },
  worker: { format: 'es' },
  // Tests write their (fake) AI calls to a temporary folder, so logs/ only ever holds real ones.
  test: { environment: 'node', testTimeout: 60_000, env: { AI_LOG_DIR: join(tmpdir(), 'datatrail-test-logs') } },
});
