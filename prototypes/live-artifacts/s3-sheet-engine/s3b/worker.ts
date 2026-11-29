import { open } from 's3b-engine';
import { measure } from './run.ts';

self.addEventListener('message', async ({ data }) => {
  try {
    const make = await open(async (name) => {
      const response = await fetch(name);
      if (!response.ok) throw new Error(`WASM fetch failed: ${response.status}`);
      return new Uint8Array(await response.arrayBuffer());
    });
    const { close, sample, ...timing } = await measure(make, data, false);
    self.addEventListener('message', close, { once: true });
    self.postMessage(timing);
  } catch (error) {
    self.postMessage({ error: String(error) });
  }
}, { once: true });
