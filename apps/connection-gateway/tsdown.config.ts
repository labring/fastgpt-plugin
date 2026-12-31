import { defineConfig } from 'tsdown';

export default defineConfig({
  entry: {
    main: 'main.ts'
  },
  deps: {
    alwaysBundle: [/^@fastgpt-plugin\//]
  },
  format: 'esm',
  clean: true,
  dts: {
    enabled: false
  },
  outExtensions() {
    return {
      js: '.mjs'
    };
  }
});
