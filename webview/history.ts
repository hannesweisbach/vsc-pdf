import type { ViewLocation } from "./docView";

/** Maximum number of positions in each direction. */
const MAX_ENTRIES = 100;

export interface NavigationHistoryHost {
  /** The position on screen, or null before the first page is shown. */
  current(): ViewLocation | null;
  /** Scrolls to a position from the history. */
  goTo(location: ViewLocation): void;
  /** Back or Forward became available or unavailable. */
  changed(): void;
}

/**
 * Positions before jumps, for Back and Forward.
 *
 * PDFLinkService calls pushCurrentPosition() before it scrolls to a link
 * target, a TOC entry or a page number, and back() or forward() for the PDF
 * actions "GoBack" and "GoForward". One instance is used for all loaded
 * versions of the document, so the history stays across reloads. Positions
 * are in PDF coordinates and do not depend on the zoom level.
 */
export class NavigationHistory {
  private readonly backStack: ViewLocation[] = [];
  private readonly forwardStack: ViewLocation[] = [];

  constructor(private readonly host: NavigationHistoryHost) {}

  get canGoBack(): boolean {
    return this.backStack.length > 0;
  }

  get canGoForward(): boolean {
    return this.forwardStack.length > 0;
  }

  /** Called by PDFLinkService before a jump. */
  pushCurrentPosition(): void {
    const here = this.host.current();
    if (!here) {
      return;
    }
    const last = this.backStack.at(-1);
    if (!last || !isSameLocation(last, here)) {
      this.backStack.push({ ...here });
      if (this.backStack.length > MAX_ENTRIES) {
        this.backStack.shift();
      }
    }
    this.forwardStack.length = 0;
    this.host.changed();
  }

  /** Called by PDFLinkService after pushCurrentPosition(). Not needed here. */
  push(): void {}

  /** Called by PDFLinkService after pushCurrentPosition(). Not needed here. */
  pushPage(): void {}

  back(): void {
    this.move(this.backStack, this.forwardStack);
  }

  forward(): void {
    this.move(this.forwardStack, this.backStack);
  }

  private move(from: ViewLocation[], to: ViewLocation[]): void {
    const target = from.pop();
    if (!target) {
      return;
    }
    const here = this.host.current();
    if (here) {
      to.push({ ...here });
    }
    this.host.goTo(target);
    this.host.changed();
  }
}

function isSameLocation(a: ViewLocation, b: ViewLocation): boolean {
  return a.pageNumber === b.pageNumber && Math.abs(a.top - b.top) < 1 && Math.abs(a.left - b.left) < 1;
}
