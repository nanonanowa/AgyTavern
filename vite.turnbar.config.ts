import { defineConfig } from 'vite';
import { viteSingleFile } from 'vite-plugin-singlefile';
import path from 'node:path';

export default defineConfig({
  root: path.resolve(__dirname, 'src/ui'),
  plugins: [viteSingleFile()],
  build: {
    outDir: path.resolve(__dirname, 'dist/ui'),
    emptyOutDir: false,
    target: 'es2022',
    assetsInlineLimit: 100000000,
    rollupOptions: {
      input: path.resolve(__dirname, 'src/ui/turn-bar.html'),
    },
  },
});
