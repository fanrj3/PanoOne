// Serve existing Agent fixtures without Vite's dependency scanner or watcher.
// Components and state are bundled from source; appearance uses the built app CSS.
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import { build } from 'esbuild';

export async function createAgentFixtureServer(options) {
  const { root, plugins = [], server: settings } = options;
  const entry = path.resolve(root, options.optimizeDeps.entries[0]);
  const entryUrl = '/' + path.relative(root, entry).replaceAll('\\', '/');
  const html = readFileSync(entry, 'utf8').replace(/src="\.\/fixture\.tsx"/, 'src="./fixture.js"')
    .replace('</head>', '<link rel="stylesheet" href="./fixture.css"></head>');
  const assets = path.join(root, 'dist/assets');
  const stylesheets = readdirSync(assets).filter(name => /^(?:index|AIIntegrationView)-.*\.css$/.test(name)
    || (options.stylesheets || []).some(prefix => name.startsWith(prefix + '-') && name.endsWith('.css')))
    .sort((a, b) => Number(b.startsWith('index-')) - Number(a.startsWith('index-')));
  assert(stylesheets.some(name => name.startsWith('index-')), 'Build the frontend before running Agent browser checks');
  const css = stylesheets.map(name => readFileSync(path.join(assets, name), 'utf8')).join('\n') + '\n' + ['agent-download-map.css', 'agent-conversation-overview.css', 'agent-download-overview.css'].map(name => readFileSync(path.join(root, 'src/components/agent', name), 'utf8')).join('\n');
  const bundle = await build({ absWorkingDir: root, entryPoints: [path.join(path.dirname(entry), 'fixture.tsx')],
    bundle: true, write: false, format: 'esm', platform: 'browser', jsx: 'automatic',
    define: { 'process.env.NODE_ENV': '"development"', __PANOON_BUILD_ID__: '"isolated-ui-qa"' }, loader: { '.css': 'empty', '.svg': 'dataurl' },
    plugins: [{ name: 'agent-fixture-boundary', setup(bundler) {
      bundler.onResolve({ filter: /.*/ }, ({ path: source, importer }) => {
        for (const plugin of plugins) {
          const resolved = plugin.resolveId?.(source, importer);
          if (resolved) return { path: resolved };
        }
      });
    } }],
  });
  const http = createServer((request, response) => {
    const url = new URL(request.url, 'http://localhost');
    const name = path.basename(url.pathname);
    if (url.pathname === entryUrl) { response.setHeader('Content-Type', 'text/html'); response.end(html); }
    else if (name === 'fixture.js') { response.setHeader('Content-Type', 'text/javascript'); response.end(bundle.outputFiles[0].text); }
    else if (name === 'fixture.css') { response.setHeader('Content-Type', 'text/css'); response.end(css); }
    else {
      const asset = /\.(woff2|webp|png|jpg)$/.test(name)
        && [path.join(assets, name), path.join(root, 'src/components/agent/assets', name)].find(file => existsSync(file));
      if (asset) { response.setHeader('Content-Type', name.endsWith('.woff2') ? 'font/woff2' : name.endsWith('.webp') ? 'image/webp' : name.endsWith('.jpg') ? 'image/jpeg' : 'image/png'); response.end(readFileSync(asset)); }
      else { response.statusCode = 404; response.end(); }
    }
  });
  return {
    address: () => http.address(),
    listen: () => new Promise((resolve, reject) => { http.once('error', reject); http.listen(settings.port, settings.host, resolve); }),
    close: () => new Promise((resolve, reject) => { http.close(error => error ? reject(error) : resolve()); http.closeAllConnections(); }),
  };
}


