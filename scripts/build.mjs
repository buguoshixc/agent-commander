import { existsSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const distDir = path.join(rootDir, 'dist');
const serverOut = path.join(distDir, 'server', 'index.mjs');
const uiOut = path.join(distDir, 'ui', 'commander.html');

async function main() {
  if (existsSync(distDir)) {
    await rm(distDir, { recursive: true, force: true });
  }
  await mkdir(path.dirname(serverOut), { recursive: true });
  await mkdir(path.dirname(uiOut), { recursive: true });

  // 1. Bundle Node MCP server
  await esbuild.build({
    entryPoints: [path.join(rootDir, 'src', 'server', 'index.ts')],
    outfile: serverOut,
    bundle: true,
    platform: 'node',
    target: 'node22',
    format: 'esm',
    minify: false,
    sourcemap: false,
    logLevel: 'info',
    banner: {
      js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);",
    },
  });

  // 2. Bundle browser MCP App UI into single self-contained HTML
  const uiBundle = await esbuild.build({
    entryPoints: [path.join(rootDir, 'src', 'ui', 'main.ts')],
    bundle: true,
    platform: 'browser',
    target: 'es2022',
    format: 'esm',
    minify: true,
    write: false,
    logLevel: 'info',
  });

  const bundledJsRaw = uiBundle.outputFiles[0]?.text ?? '';
  const safeJs = bundledJsRaw.replace(/<\/script>/gi, '<\\/script>');
  const cssText = await readFile(path.join(rootDir, 'src', 'ui', 'styles.css'), 'utf8');
  const htmlTemplate = await readFile(path.join(rootDir, 'src', 'ui', 'index.html'), 'utf8');

  const finalHtml = htmlTemplate
    .replace('/*__INLINE_CSS__*/', () => cssText)
    .replace('/*__INLINE_JS__*/', () => safeJs);

  const bytes = Buffer.byteLength(finalHtml, 'utf8');
  if (bytes >= 10 * 1024 * 1024) {
    throw new Error(`Bundled UI HTML exceeds 10 MiB limit (${bytes} bytes)`);
  }
  if (/<script[^>]+src=/i.test(finalHtml) || /<link[^>]+stylesheet/i.test(finalHtml)) {
    throw new Error('Bundled UI HTML contains external script or stylesheet references!');
  }

  await writeFile(uiOut, finalHtml, 'utf8');
  console.log(`Built server bundle: ${serverOut}`);
  console.log(`Built single-file UI: ${uiOut} (${(bytes / 1024).toFixed(1)} KiB)`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
