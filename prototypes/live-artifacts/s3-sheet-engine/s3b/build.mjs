import { build } from 'esbuild';
import { copyFile, mkdir, readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { gzipSync } from 'node:zlib';

const require = createRequire(import.meta.url);
const out = '.s3b';
const formualizer = dirname(require.resolve('formualizer/pkg/formualizer_wasm.js'));
const iron = dirname(require.resolve('@ironcalc/wasm'));
await mkdir(out, { recursive: true });
await copyFile(join(iron, 'wasm_bg.wasm'), join(out, 'iron.wasm'));
await copyFile(join(formualizer, 'formualizer_wasm_bg.wasm'), join(out, 'formualizer.wasm'));

for (const engine of ['iron', 'formualizer', 'xlcalc', 'univer']) {
  const plugins = [{
    name: 'workbook-engines',
    setup(builder) {
      builder.onResolve({ filter: /^s3b-engine$/ }, () => ({ path: join(import.meta.dirname, engine + '.ts') }));
      builder.onResolve({ filter: /^(s3b-formualizer-binary|\.\.\/pkg\/formualizer_wasm\.js)$/ },
        () => ({ path: 'formualizer', namespace: 'wasm-init' }));
      builder.onLoad({ filter: /.*/, namespace: 'wasm-init' }, () => ({
        resolveDir: formualizer,
        contents: `
          import * as glue from './formualizer_wasm_bg.js';
          export * from './formualizer_wasm_bg.js';
          export async function initializeBinary(bytes) {
            const { instance } = await WebAssembly.instantiate(bytes, {
              './formualizer_wasm_bg.js': glue,
            });
            glue.__wbg_set_wasm(instance.exports);
            instance.exports.__wbindgen_start();
          }
        `,
      }));
    },
  }];
  for (const [platform, entry, suffix] of [
    ['node', `s3b/${engine}.ts`, 'node'],
    ['browser', 's3b/worker.ts', 'worker'],
  ]) {
    await build({
      entryPoints: [entry], bundle: true, minify: true, target: 'es2022',
      platform, format: platform === 'node' ? 'cjs' : 'esm',
      outfile: `${out}/${engine}.${suffix}.${platform === 'node' ? 'cjs' : 'js'}`,
      plugins,
    });
  }
  const js = await readFile(`${out}/${engine}.worker.js`);
  const wasm = ['iron', 'formualizer'].includes(engine) ? await readFile(`${out}/${engine}.wasm`) : null;
  console.log(JSON.stringify({ engine, js: js.length, jsGzip: gzipSync(js).length,
    wasm: wasm?.length ?? 0, wasmGzip: wasm ? gzipSync(wasm).length : 0 }));
}
