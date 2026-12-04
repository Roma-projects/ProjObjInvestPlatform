import { execFileSync } from 'node:child_process';
import { cp, mkdir, readdir, readFile, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const frontendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outputDir = path.join(frontendRoot, 'dist');
const runtimeEntries = ['assets', 'css', 'js', 'src', 'vendor'];
const ignoredDirectories = new Set(['.git', 'design-reference', 'dist', 'node_modules']);
const deferredRoutes = new Set(['analytics.html']);
const ignoredSchemes = /^(?:https?:|mailto:|tel:|data:|javascript:|blob:|\/\/)/i;

async function* filesUnder(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const fullPath = path.join(directory, entry.name);
    if (entry.isDirectory() && !ignoredDirectories.has(entry.name)) yield* filesUnder(fullPath);
    else if (entry.isFile()) yield fullPath;
  }
}

function localTarget(sourceFile, reference) {
  const cleanReference = reference.trim().split(/[?#]/, 1)[0];
  if (!cleanReference || cleanReference.startsWith('#') || ignoredSchemes.test(cleanReference)) return null;
  let decoded;
  try {
    decoded = decodeURIComponent(cleanReference);
  } catch {
    throw new Error(`Некорректный URL-encoding в ссылке ${reference} (${path.relative(frontendRoot, sourceFile)})`);
  }
  return decoded.startsWith('/')
    ? path.resolve(frontendRoot, `.${decoded}`)
    : path.resolve(path.dirname(sourceFile), decoded);
}

async function assertReferenceExists(sourceFile, reference) {
  const target = localTarget(sourceFile, reference);
  if (!target) return;
  const relativeTarget = path.relative(frontendRoot, target).replaceAll('\\', '/');
  if (deferredRoutes.has(relativeTarget)) return;
  if (relativeTarget.startsWith('../') || path.isAbsolute(relativeTarget)) {
    throw new Error(`Ссылка выходит за каталог фронтенда: ${reference} (${path.relative(frontendRoot, sourceFile)})`);
  }
  try {
    await stat(target);
  } catch {
    throw new Error(`Не найден локальный ресурс ${reference} (${path.relative(frontendRoot, sourceFile)})`);
  }
}

async function validateHtml(htmlFile) {
  const html = await readFile(htmlFile, 'utf8');
  const references = [...html.matchAll(/\b(?:src|href)\s*=\s*(["'])(.*?)\1/gi)];
  for (const [, , reference] of references) await assertReferenceExists(htmlFile, reference);
}

async function validateCss(cssFile) {
  const css = await readFile(cssFile, 'utf8');
  const references = [...css.matchAll(/url\(\s*(["']?)(.*?)\1\s*\)/gi)];
  for (const [, , reference] of references) await assertReferenceExists(cssFile, reference);
}

async function main() {
  const sourceFiles = [];
  for await (const file of filesUnder(frontendRoot)) sourceFiles.push(file);
  const htmlFiles = sourceFiles.filter((file) => file.endsWith('.html'));
  const cssFiles = sourceFiles.filter((file) => file.endsWith('.css'));
  const jsFiles = sourceFiles.filter((file) => /\.(?:js|mjs|cjs)$/.test(file));
  if (!htmlFiles.length) throw new Error('В frontend не найдены HTML-страницы.');

  for (const file of htmlFiles) await validateHtml(file);
  for (const file of cssFiles) await validateCss(file);
  for (const file of jsFiles) execFileSync(process.execPath, ['--check', file], { stdio: 'inherit' });

  await rm(outputDir, { recursive: true, force: true });
  await mkdir(outputDir, { recursive: true });
  for (const file of htmlFiles) await cp(file, path.join(outputDir, path.basename(file)));
  for (const entry of runtimeEntries) {
    const source = path.join(frontendRoot, entry);
    try {
      await stat(source);
      await cp(source, path.join(outputDir, entry), { recursive: true });
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }

  console.log(`Frontend build complete: ${htmlFiles.length} HTML pages, ${cssFiles.length} stylesheets, ${jsFiles.length} JavaScript files → ${path.relative(frontendRoot, outputDir)}`);
  console.log(`Deferred route links allowed for future implementation: ${[...deferredRoutes].join(', ')}`);
}

main().catch((error) => {
  console.error(`Frontend build failed: ${error.message}`);
  process.exitCode = 1;
});