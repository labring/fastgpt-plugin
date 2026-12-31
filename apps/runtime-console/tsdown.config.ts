import { defineConfig } from 'tsdown';

export default defineConfig({
  entry: {
    index: './server/index.ts'
  },
  format: ['esm'],
  platform: 'node',
  target: 'node22',
  outDir: 'dist/server',
  clean: true,
  dts: false,
  sourcemap: false
});
