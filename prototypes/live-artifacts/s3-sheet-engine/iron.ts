import {readFileSync} from 'node:fs'; import {createRequire} from 'node:module'; import {initSync,Model} from '@ironcalc/wasm';
const require=createRequire(import.meta.url); initSync({module:readFileSync(require.resolve('@ironcalc/wasm').replace(/wasm\.js$/,'wasm_bg.wasm'))});
export function iron(){return new Model('spike','en','UTC','en');}
