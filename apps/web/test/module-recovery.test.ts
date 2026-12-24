import { describe, expect, it, vi } from 'vitest';

import { installModuleRecovery, isModuleLoadFailure, warmModule } from '../src/module-recovery.js';

function createPage({
  online = true,
  storage = true,
  draft = false,
  fields = [] as object[],
} = {}) {
  const items = new Map<string, string>();
  const reload = vi.fn();
  const fetch = vi.fn(async () => new Response());
  const page = Object.assign(new EventTarget(), {
    fetch,
    navigator: { onLine: online },
    location: { pathname: '/s/link', reload },
    document: { querySelector: () => (draft ? {} : null), querySelectorAll: () => fields },
    setTimeout: (run: () => void) => setTimeout(run, 0),
  });
  Object.defineProperty(page, 'sessionStorage', {
    get: () => {
      if (!storage) throw new Error('Storage is blocked');
      return {
        getItem: (key: string) => items.get(key) ?? null,
        setItem: (key: string, value: string) => void items.set(key, value),
      };
    },
  });
  installModuleRecovery(page as unknown as Window);
  return { page, reload, fetch };
}

function nextTask(): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
}

async function fail(page: EventTarget, payload = new Error('Chunk unavailable')) {
  page.dispatchEvent(Object.assign(new Event('vite:preloadError'), { payload }));
  await nextTask();
  return payload;
}

const field = (value: string, editor: object | null = null) => ({ value, closest: () => editor });

describe('failed module downloads', () => {
  it('reload the page once per path per minute', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { page, reload } = createPage();
    expect(isModuleLoadFailure(await fail(page))).toBe(true);
    await fail(page);
    expect(reload).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(60_000);
    await fail(page);
    expect(reload).toHaveBeenCalledTimes(2);
    vi.useRealTimers();
  });

  it.each([
    ['the browser is offline', { online: false }],
    ['storage is unavailable', { storage: false }],
    ['a field holds typed text', { fields: [field('draft')] }],
    ['a component keeps a draft that is off screen', { draft: true }],
  ])('do not reload when %s', async (_name, options) => {
    const { page, reload } = createPage(options);
    await fail(page);
    expect(reload).not.toHaveBeenCalled();
  });

  it('reload past empty fields and fields a live editor guards', async () => {
    const { page, reload } = createPage({ fields: [field('  '), field('cell', {})] });
    await fail(page);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('do not reload when the page asks to stay', async () => {
    const { page, reload } = createPage();
    page.addEventListener('beforeunload', (event) => event.preventDefault());
    await fail(page);
    expect(reload).not.toHaveBeenCalled();
  });

  it('fetch a failed preload again before the reload', async () => {
    const { page, reload, fetch } = createPage();
    const preload = Object.assign(new Event('error'), { rel: 'modulepreload', href: '/chunk.js' });
    Object.defineProperty(preload, 'target', { value: preload });
    page.dispatchEvent(preload);
    await fail(page);
    expect(fetch).toHaveBeenCalledWith('/chunk.js', { cache: 'reload' });
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('do not reload for a warm-up', async () => {
    const { page, reload } = createPage();
    const error = new Error('Chunk unavailable');
    const load = Promise.resolve().then(() => {
      // Vite dispatches the event before the import rejects.
      page.dispatchEvent(Object.assign(new Event('vite:preloadError'), { payload: error }));
      throw error;
    });
    warmModule(load);
    await nextTask();
    expect(reload).not.toHaveBeenCalled();
  });
});
