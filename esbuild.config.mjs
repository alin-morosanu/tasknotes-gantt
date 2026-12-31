import esbuild from 'esbuild';
import process from 'process';
import { readFile } from 'node:fs/promises';
import { builtinModules, isBuiltin } from 'node:module';
import { publishedReleases } from './scripts/changelog.mjs';
import { deploy } from './scripts/deploy.mjs';

const production = process.argv[2] === 'production';

const deployPlugin = {
  name: 'deploy-to-vault',
  setup(build) {
    build.onEnd((result) => {
      if (result.errors.length > 0) return;
      deploy({ quiet: true });
    });
  }
};

/**
 * The CLI is a separate bundle on purpose.
 *
 * It depends on `node:fs` and `yaml`, neither of which may enter the plugin bundle —
 * Obsidian's plugin runtime has no filesystem module, and pulling one in would break
 * the plugin at load. Keeping the entry points apart makes that structural rather
 * than a rule someone has to remember.
 */
const NODE_BANNER = [
  '#!/usr/bin/env node',
  "import { createRequire as __tngCreateRequire } from 'node:module';",
  'const require = __tngCreateRequire(import.meta.url);'
].join('\n');

async function buildNodeEntry(entry, outfile) {
  await esbuild.build({
    entryPoints: [entry],
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node18',
    outfile,
    // `yaml` ships CommonJS, and esbuild's ESM output stubs `require` with a shim that
    // throws on builtins. Handing it a real `createRequire` lets a CJS dependency load
    // its own dependencies without forcing the whole entry to CommonJS.
    banner: { js: NODE_BANNER },
    external: [...builtinModules.map((m) => `node:${m}`), ...builtinModules],
    minify: production,
    sourcemap: production ? false : 'inline',
    logLevel: 'info'
  });
}

/** The two Node entries: the CLI, and the MCP server that wraps the same core. */
async function buildNodeEntries() {
  await buildNodeEntry('scripts/cli/main.ts', 'bin/tng.mjs');
  await buildNodeEntry('scripts/mcp/main.ts', 'bin/tng-mcp.mjs');
}

const context = await esbuild.context({
  entryPoints: ['src/main.ts'],
  bundle: true,
  // Mobile Obsidian supplies only the host module. Reject desktop-only calls,
  // including ones buried in lazily loaded parts of the plugin.
  platform: 'browser',
  external: ['obsidian'],
  format: 'cjs',
  target: 'es2021',
  sourcemap: production ? false : 'inline',
  treeShaking: true,
  outfile: 'main.js',
  minify: production,
  logLevel: 'info',
  plugins: [
    {
      name: 'bundle-release-notes',
      setup(build) {
        build.onLoad({ filter: /[/\\]CHANGELOG\.md$/ }, async ({ path }) => ({
          contents: JSON.stringify(publishedReleases(await readFile(path, 'utf8'))),
          loader: 'json'
        }));
      }
    },
    {
      name: 'mobile-compatible-plugin',
      setup(build) {
        build.onResolve({ filter: /.*/ }, ({ path }) => {
          if (isBuiltin(path) || path === 'electron' || path.startsWith('electron/')) {
            return { errors: [{ text: 'Desktop-only import in the Obsidian plugin: ' + path }] };
          }
        });
      }
    },
    deployPlugin
  ]
});

if (production) {
  await context.rebuild();
  await context.dispose();
  await buildNodeEntries();
} else {
  await buildNodeEntries();
  await context.watch();
}
