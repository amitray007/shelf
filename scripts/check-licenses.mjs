// Runtime includes the workspace production dependency graph and packages in the web bundle,
// even if declared for development. Remaining installed packages are build/test dependencies.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import parseSpdx from 'spdx-expression-parse';

const root = fileURLToPath(new URL('../', import.meta.url));
const webRoot = join(root, 'apps/web');
const runtimeLicenses = new Set([
  'MIT',
  'Apache-2.0',
  'BSD-2-Clause',
  'BSD-3-Clause',
  'ISC',
  '0BSD',
  'BlueOak-1.0.0',
  'Zlib',
]);

// The parser uses these SPDX reference datasets only during license checks.
const buildDataLicenses = new Map([
  ['spdx-license-ids', 'CC0-1.0'],
  ['spdx-exceptions', 'CC-BY-3.0'],
]);

function expressionAllowed(node, allowed) {
  if (node.conjunction === 'or') {
    return expressionAllowed(node.left, allowed) || expressionAllowed(node.right, allowed);
  }
  if (node.conjunction === 'and') {
    return expressionAllowed(node.left, allowed) && expressionAllowed(node.right, allowed);
  }
  return !node.plus && !node.exception && allowed.has(node.license);
}

function licenseAllowed(name, license, kind) {
  const allowed = new Set(runtimeLicenses);
  if (name.startsWith('@fontsource/') || name.startsWith('@fontsource-variable/')) {
    allowed.add('OFL-1.1');
  }
  if (kind === 'build/test') {
    allowed.add('MPL-2.0');
    const dataLicense = buildDataLicenses.get(name);
    if (dataLicense) allowed.add(dataLicense);
  }
  const identifier = license.trim();
  // Pierre's packages publish Apache-2.0 with a lowercase identifier.
  try {
    return expressionAllowed(
      parseSpdx(identifier === 'apache-2.0' ? 'Apache-2.0' : identifier),
      allowed,
    );
  } catch {
    return false;
  }
}

function pnpm(args, stdio = ['ignore', 'pipe', 'inherit']) {
  return execFileSync('pnpm', args, { cwd: root, encoding: 'utf8', stdio });
}

function installedPackages(...flags) {
  const inventory = JSON.parse(
    pnpm(['--recursive', '--include-workspace-root', 'licenses', 'list', '--json', ...flags]),
  );
  return Object.entries(inventory).flatMap(([license, packages]) =>
    packages.flatMap(({ name, versions }) =>
      versions.map((version) => ({ name, version, license })),
    ),
  );
}

async function browserPackages() {
  pnpm(['--filter', '@shelf/web^...', 'run', 'build'], 'inherit');
  const requireFromWeb = createRequire(join(webRoot, 'package.json'));
  const { build } = await import(pathToFileURL(requireFromWeb.resolve('vite')).href);
  const result = await build({
    root: webRoot,
    logLevel: 'warn',
    build: { write: false, reportCompressedSize: false },
  });
  return [...bundlePackageRoots([result].flat())].map((directory) => {
    const { name, version, license } = JSON.parse(
      readFileSync(join(directory, 'package.json'), 'utf8'),
    );
    return { name, version, license: typeof license === 'string' ? license : 'UNKNOWN' };
  });
}

function bundlePackageRoots(bundles) {
  const packageRoots = new Set();
  for (const { output } of bundles) {
    for (const chunk of output) {
      if (chunk.type !== 'chunk') continue;
      for (const id of chunk.moduleIds) {
        // The last node_modules segment identifies the package in pnpm's virtual store.
        const match = /^(.*[/\\]node_modules[/\\](?:@[^/\\]+[/\\])?[^/\\]+)[/\\]/u.exec(id);
        if (match && !id.startsWith('\0')) packageRoots.add(match[1]);
      }
    }
  }
  return packageRoots;
}

const packageKey = ({ name, version }) => `${name}@${version}`;
const installed = installedPackages();
const runtime = [...installedPackages('--prod'), ...(await browserPackages())];
const runtimeKeys = new Set(runtime.map(packageKey));
const packages = new Map([...runtime, ...installed].map((pkg) => [packageKey(pkg), pkg]));
const violations = [];

for (const [key, { name, license }] of packages) {
  if (name === 'tldraw' || name.startsWith('@tldraw/')) continue;
  const kind = runtimeKeys.has(key) ? 'runtime' : 'build/test';
  if (licenseAllowed(name, license, kind)) continue;
  violations.push(`${key}  ${license}  ${kind}`);
}

if (violations.length > 0) {
  console.error(`License policy violations:\n${violations.sort().join('\n')}`);
  process.exitCode = 1;
} else {
  console.log(`License policy passed for ${packages.size} package versions.`);
}
