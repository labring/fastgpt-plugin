import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseEnv } from 'node:util';

import react from '@vitejs/plugin-react';
import { defineConfig, type Plugin } from 'vite';

import { readConsoleConfig } from './server/config';
import { createConsoleApiHandler } from './server/handler';

function loadDevEnv(rootDir: string): Record<string, string | undefined> {
  const merged: Record<string, string | undefined> = {};
  for (const filename of ['.env', '.env.local']) {
    const filePath = resolve(rootDir, filename);
    if (!existsSync(filePath)) continue;
    try {
      const parsed = parseEnv(readFileSync(filePath, 'utf8'));
      Object.assign(merged, parsed);
    } catch {
      // Ignore malformed local env file during dev boot
    }
  }
  return { ...merged, ...process.env };
}

function consoleBffPlugin(): Plugin {
  return {
    name: 'runtime-console-bff',
    configureServer(server) {
      const handler = createConsoleApiHandler(readConsoleConfig(loadDevEnv(server.config.root)));
      server.middlewares.use((req, res, next) => {
        void handler(req, res)
          .then((handled) => {
            if (!handled) next();
          })
          .catch(next);
      });
    },
    configurePreviewServer(server) {
      const handler = createConsoleApiHandler(readConsoleConfig(loadDevEnv(server.config.root)));
      server.middlewares.use((req, res, next) => {
        void handler(req, res)
          .then((handled) => {
            if (!handled) next();
          })
          .catch(next);
      });
    }
  };
}

export default defineConfig({
  plugins: [react(), consoleBffPlugin()],
  build: {
    outDir: 'dist/client',
    emptyOutDir: true
  },
  server: {
    port: 5175
  },
  preview: {
    port: 4175
  }
});
