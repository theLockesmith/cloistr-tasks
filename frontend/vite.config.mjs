import { readFileSync } from 'node:fs';
import { cloistrViteConfig, buildVersionPlugin } from '@cloistr/vite-config';

// The container's nginx serves /config.js; the dev server has none, and without
// it the page refuses to start. Serve it from the same template and the same
// CLOISTR_* variables, so `npm run dev` is configured like a deployment.
const devConfigJs = {
  name: 'dev-config-js',
  apply: 'serve',
  configureServer(server) {
    const template = readFileSync(new URL('./default.conf.template', import.meta.url), 'utf8');
    const body = template.match(/return 200 '(window\.__CLOISTR_CONFIG__=.*)';/)[1]
      .replace(/\$\{(\w+)\}/g, (_, name) => process.env[name] ?? '');
    server.middlewares.use('/config.js', (req, res) => {
      res.setHeader('Content-Type', 'application/javascript');
      res.setHeader('Cache-Control', 'no-store');
      res.end(body);
    });
  },
};

export default cloistrViteConfig({
  // Writes /version.json (commit, ref, pipeline, builtAt) so a deploy can be
  // proven by the commit it serves. The factory does not add it on its own.
  plugins: [buildVersionPlugin(), devConfigJs],
  test: {
    // A full runtime config (hosts under .invalid) before every test:
    // @cloistr/ui and collab-common fail closed without one.
    setupFiles: ['@cloistr/collab-common/testing/setup'],
  },
  server: {
    port: 3000,
  },
  esbuild: {
    loader: 'jsx',
    include: /src\/.*\.js$/,
    exclude: [],
  },
  optimizeDeps: {
    esbuildOptions: {
      loader: {
        '.js': 'jsx',
      },
    },
  },
});
