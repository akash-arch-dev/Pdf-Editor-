import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import fs from 'fs';
import path from 'path';
import {defineConfig} from 'vite';

export default defineConfig(() => {
  return {
    plugins: [
      react(),
      tailwindcss(),
      // Copies src/assets into dist/ so root-relative URLs like
      // "/src/assets/images/..." (e.g. generate_image output) still resolve
      // in production builds. Do not remove.
      {
        name: 'copy-unbundled-src-assets',
        apply: 'build',
        closeBundle(error?: Error): void {
          if (error) {
            return;
          }
          const distDir = path.resolve(__dirname, 'dist');
          const srcAssets = path.resolve(__dirname, 'src/assets');
          const distAssets = path.resolve(distDir, 'src/assets');
          if (fs.existsSync(distDir) && fs.existsSync(srcAssets)) {
            fs.cpSync(srcAssets, distAssets, {recursive: true, force: true});
          }
        },
      },
      {
        name: 'pdfjs-static-assets',
        configureServer(server) {
          const pdfjsRoot = path.resolve(__dirname, 'node_modules/pdfjs-dist');
          const allowedDirs = new Set(['cmaps', 'standard_fonts', 'iccs', 'wasm']);
          const mimeMap: Record<string, string> = {
            '.bcmap': 'application/octet-stream',
            '.pfb': 'application/octet-stream',
            '.ttf': 'font/ttf',
            '.otf': 'font/otf',
            '.icc': 'application/vnd.iccprofile',
            '.wasm': 'application/wasm',
            '.mjs': 'application/javascript',
            '.js': 'application/javascript',
            '.json': 'application/json',
          };
          server.middlewares.use('/pdfjs', (req, res, next) => {
            const cleanUrl = (req.url || '').split('?')[0].replace(/^\/+/, '');
            const [topDir, ...rest] = cleanUrl.split('/');
            if (!allowedDirs.has(topDir) || rest.length === 0) {
              return next();
            }
            const candidate = path.resolve(pdfjsRoot, topDir, rest.join('/'));
            const allowedRoot = path.resolve(pdfjsRoot, topDir);
            if (!candidate.startsWith(allowedRoot + path.sep) || !fs.existsSync(candidate) || fs.statSync(candidate).isDirectory()) {
              return next();
            }
            const ext = path.extname(candidate).toLowerCase();
            res.setHeader('Content-Type', mimeMap[ext] || 'application/octet-stream');
            fs.createReadStream(candidate).pipe(res);
          });
        },
        closeBundle(error?: Error): void {
          if (error) {
            return;
          }
          const distDir = path.resolve(__dirname, 'dist');
          const pdfjsRoot = path.resolve(__dirname, 'node_modules/pdfjs-dist');
          if (!fs.existsSync(distDir)) return;
          for (const folder of ['cmaps', 'standard_fonts', 'iccs', 'wasm']) {
            const src = path.join(pdfjsRoot, folder);
            const dest = path.join(distDir, 'pdfjs', folder);
            if (fs.existsSync(src)) {
              fs.cpSync(src, dest, {recursive: true, force: true});
            }
          }
        },
      },
    ],
    resolve: {
      alias: {
        '@': path.resolve(__dirname, '.'),
      },
    },
    server: {
      host: '0.0.0.0',
      port: 3000,
      allowedHosts: true,
      // HMR is disabled in AI Studio via DISABLE_HMR env var.
      // Do not modify—file watching is disabled to prevent flickering during agent edits.
      hmr: process.env.DISABLE_HMR !== 'true',
      // Disable file watching when DISABLE_HMR is true to save CPU during agent edits.
      watch: process.env.DISABLE_HMR === 'true' ? null : {},
    },
  };
});
