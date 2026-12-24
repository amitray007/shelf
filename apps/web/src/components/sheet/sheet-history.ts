/**
 * Gives every open sheet its own browser history entry, so the phone's back button closes the front
 * sheet before it leaves the page. History works in every Android WebView; `CloseWatcher` does not.
 *
 * A sheet's entry repeats the router's state, so to the router it is the same page. Steps between
 * entries of one page never reach the router, which would load the page's data again.
 */

/** The parts of the browser this needs. Tests pass a fake. */
export interface HistoryHost {
  state(): unknown;
  href(): string;
  push(state: unknown): void;
  replace(state: unknown, href: string): void;
  go(delta: number): void;
  wait(run: () => void, milliseconds: number): void;
}

interface Mark {
  /** The entry's position in this tab's history. */
  readonly at: number;
  /** How many open sheets the entry stands for. */
  readonly sheets: number;
}

interface Page {
  readonly state: Record<string, unknown>;
  readonly href: string;
}

interface Sheet {
  readonly close: () => void;
  asked: boolean;
}

/** Lets a menu that opens a dialog hand its entry over instead of leaving and adding one. */
const HANDOVER_MS = 50;
/** How long a sheet may take to close. One that stays, such as a busy dialog, gets its entry back. */
const REFUSAL_MS = 30;
/** When to stop waiting for a step that the browser dropped. It is not repeated: a late one would
 * then count twice and leave the page. */
const LOST_STEP_MS = 3000;

function readState(value: unknown): { mark: Mark | undefined; state: Record<string, unknown> } {
  // The router reads a missing index as null, never as undefined.
  const { shelfSheets, ...state } = (value ?? { idx: null }) as Record<string, unknown>;
  return { mark: shelfSheets as Mark | undefined, state };
}

/** The position of the page itself, below the entries of its sheets. */
function pagePosition({ at, sheets }: Mark): number {
  return at - sheets;
}

export class SheetHistory {
  private readonly host: HistoryHost;
  private readonly open: Sheet[] = [];
  private mark: Mark;
  private page: Page;
  /** The step this class asked for and still waits on. */
  private step: { overtaken: boolean } | undefined;
  /** Only the latest request to settle counts. */
  private request = 0;

  constructor(host: HistoryHost) {
    this.host = host;
    const { mark, state } = readState(host.state());
    this.mark = mark ?? { at: 0, sheets: 0 };
    this.page = { state, href: host.href() };
    this.write();
  }

  get position(): number {
    return this.mark.at;
  }

  /** Call after the router or the page changed the current entry or added one. */
  moved(): void {
    const { mark, state } = readState(this.host.state());
    const added = mark === undefined && state['idx'] !== this.page.state['idx'];
    if (added) {
      this.mark = { at: this.mark.at + 1, sheets: 0 };
      if (this.step !== undefined) this.step.overtaken = true;
    }
    this.page = { state, href: this.host.href() };
    if (mark === undefined) this.write();
    if (added) this.settleSoon(HANDOVER_MS);
  }

  /** Adds an open sheet. The returned call removes it once it has closed. */
  add(close: () => void): () => void {
    const sheet: Sheet = { close, asked: false };
    this.open.push(sheet);
    this.settleSoon(HANDOVER_MS);
    return () => {
      const index = this.open.indexOf(sheet);
      if (index === -1) return;
      this.open.splice(index, 1);
      this.settleSoon(HANDOVER_MS);
    };
  }

  /** Call on every popstate before the router. Returns true when the router must not see it. */
  traversed(): boolean {
    const { mark, state } = readState(this.host.state());
    const step = this.step;
    this.step = undefined;
    if (step?.overtaken === true && mark !== undefined && mark.at !== this.mark.at) {
      // A link's page arrived while a sheet's entry was being left, so the step undid the link.
      this.travel(this.mark.at - mark.at);
      return true;
    }
    const samePage = mark !== undefined && pagePosition(mark) === pagePosition(this.mark);
    this.mark = mark ?? { at: this.mark.at + 1, sheets: 0 };
    // What changed in place under a sheet, such as the revision, also holds after it closes.
    if (!samePage) this.page = { state, href: this.host.href() };
    this.write();
    if (step === undefined) {
      for (const sheet of this.open.slice(this.mark.sheets).toReversed()) {
        if (sheet.asked) continue;
        sheet.asked = true;
        sheet.close();
      }
    }
    this.settleSoon(step === undefined ? REFUSAL_MS : 0);
    return samePage;
  }

  /** Makes the history match the open sheets. */
  settle(): void {
    if (this.step !== undefined) return;
    for (const sheet of this.open) sheet.asked = false;
    const extra = this.mark.sheets - this.open.length;
    if (extra > 0) {
      this.travel(-extra);
      return;
    }
    while (this.mark.sheets < this.open.length) {
      this.mark = { at: this.mark.at + 1, sheets: this.mark.sheets + 1 };
      this.host.push({ ...this.page.state, shelfSheets: this.mark });
    }
  }

  private settleSoon(milliseconds: number): void {
    this.request += 1;
    const { request } = this;
    this.host.wait(() => {
      if (this.request === request) this.settle();
    }, milliseconds);
  }

  private travel(delta: number): void {
    const step = { overtaken: false };
    this.step = step;
    this.host.go(delta);
    this.host.wait(() => {
      if (this.step !== step) return;
      this.step = undefined;
      if (this.open.length > this.mark.sheets) this.settle();
    }, LOST_STEP_MS);
  }

  private write(): void {
    this.host.replace({ ...this.page.state, shelfSheets: this.mark }, this.page.href);
  }
}

let current: SheetHistory | undefined;

/** Starts before the router, so that it can hold back the steps that only close a sheet. */
export function installSheetHistory(): SheetHistory {
  const history = new SheetHistory({
    state: () => window.history.state,
    href: () => window.location.href,
    push: (state) => window.history.pushState(state, ''),
    replace: (state, href) => window.history.replaceState(state, '', href),
    go: (delta) => window.history.go(delta),
    wait: (run, milliseconds) => void window.setTimeout(run, milliseconds),
  });
  window.addEventListener(
    'popstate',
    (event) => {
      if (history.traversed()) event.stopImmediatePropagation();
    },
    { capture: true },
  );
  // A reload keeps the entries of the sheets that were open, but not the sheets.
  window.addEventListener('load', () => history.settle(), { once: true });
  current = history;
  return history;
}

/** Follows an open sheet in the browser history. Call the returned function when it closes. */
export function followSheet(close: () => void): () => void {
  return current?.add(close) ?? (() => {});
}

/** Where the current entry stands in this tab's history. */
export function historyPosition(): number {
  return current?.position ?? 0;
}

/** Changes the address in place. An open sheet's entry passes the change on when it closes. */
export function replaceAddress(url: string): void {
  window.history.replaceState(window.history.state, '', url);
  current?.moved();
}
