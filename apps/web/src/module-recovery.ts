// Browsers remember a failed import(), so only a page reload can fetch that module again.
const RELOAD_INTERVAL_MS = 60_000;

const failures = new WeakSet<object>();
const speculative = new WeakSet<object>();
const failedPreloads = new Set<string>();

export function isModuleLoadFailure(error: unknown): boolean {
  return typeof error === 'object' && error !== null && failures.has(error);
}

/** Loads a module before it is needed. A failure here never reloads the page. */
export function warmModule(load: Promise<unknown>): void {
  void load.catch((error: unknown) => {
    if (typeof error === 'object' && error !== null) speculative.add(error);
  });
}

// WebKit keeps a failed modulepreload across a reload unless the file is fetched again.
export async function reloadPage(page: Window = window): Promise<void> {
  await Promise.allSettled(
    [...failedPreloads].map((href) => page.fetch(href, { cache: 'reload' })),
  );
  page.location.reload();
}

export function installModuleRecovery(page: Window): void {
  // Resource errors do not bubble, so only a capturing listener sees them.
  page.addEventListener(
    'error',
    ({ target }) => {
      const link = target as Partial<HTMLLinkElement> | null;
      if (link?.rel === 'modulepreload' && link.href) failedPreloads.add(link.href);
    },
    true,
  );
  page.addEventListener('vite:preloadError', ({ payload }) => {
    failures.add(payload);
    // Wait for warmModule's rejection handler, which runs after this event.
    page.setTimeout(() => {
      if (!speculative.has(payload) && canReload(page)) void reloadPage(page);
    });
  });
}

function canReload(page: Window): boolean {
  return page.navigator.onLine && !hasTypedText(page) && !asksToStay(page) && claimReload(page);
}

// Live editors guard their own unsaved work through beforeunload.
function hasTypedText(page: Window): boolean {
  const fields = page.document.querySelectorAll<HTMLElement>(
    'textarea:not([readonly]):not(:disabled), [contenteditable]:not([contenteditable="false"])',
  );
  return [...fields].some((field) => {
    const text = 'value' in field ? String(field.value) : field.textContent;
    return field.closest('.live-viewer') === null && (text ?? '').trim() !== '';
  });
}

function asksToStay(page: Window): boolean {
  const leave = new Event('beforeunload', { cancelable: true });
  page.dispatchEvent(leave);
  return leave.defaultPrevented;
}

/** Allows one reload per path per interval, so a module that stays broken cannot loop. */
function claimReload(page: Window): boolean {
  try {
    const key = `shelf:module-reload:${page.location.pathname}`;
    const previous = page.sessionStorage.getItem(key);
    if (previous !== null && Date.now() - Number(previous) < RELOAD_INTERVAL_MS) return false;
    page.sessionStorage.setItem(key, String(Date.now()));
    return true;
  } catch {
    return false;
  }
}
