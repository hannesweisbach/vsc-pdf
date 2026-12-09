import { AnnotationMode, type PDFDocumentLoadingTask, type PDFDocumentProxy } from "./pdfjs";
import { EventBus, LinkTarget, PDFFindController, PDFLinkService, PDFViewer, RenderingStates } from "pdfjs-dist/web/pdf_viewer.mjs";
import type { NavigationHistory } from "./history";

/** A position in the document, as pdf.js reports it in "updateviewarea". */
export interface ViewLocation {
  /** First visible page, 1-based. */
  pageNumber: number;
  /** PDF coordinates of the top left corner of the view on that page. */
  left: number;
  top: number;
}

/** What a reload restores. */
export interface ViewTarget {
  location: ViewLocation | null;
  /** pdf.js scale value: "auto", "page-width", "page-fit", "page-actual" or a number as string. */
  scale: string;
}

interface VisiblePages {
  views: { id: number; view: { renderingState: number } }[];
}

/**
 * PDFLinkService that keeps the promise of the last jump to a destination.
 * setHash() starts such a jump for a named or explicit destination, but does
 * not return the promise.
 */
class LinkService extends PDFLinkService {
  lastJump: Promise<void> = Promise.resolve();

  override goToDestination(dest: Parameters<PDFLinkService["goToDestination"]>[0]): Promise<void> {
    this.lastJump = super.goToDestination(dest);
    return this.lastJump;
  }
}

/**
 * One pdf.js viewer for one loaded document, in its own scroll container.
 * A reload creates a second DocView, renders it hidden behind the current
 * one, and then swaps the two (see main.ts).
 */
export class DocView {
  readonly container: HTMLDivElement;
  readonly eventBus = new EventBus();
  readonly linkService: LinkService;
  readonly findController: PDFFindController;
  readonly viewer: PDFViewer;
  /** Last location from "updateviewarea". */
  location: ViewLocation | null = null;
  /** The user scrolled, clicked or typed in this view. */
  userInteracted = false;

  /**
   * Settles when the view is destroyed, for example when a reload replaces
   * it. A request to the worker for the document can then fail, or never
   * get an answer.
   */
  readonly whenDestroyed: Promise<void>;

  private readonly pagesInit: Promise<void>;
  private readonly initialPosition: Promise<void>;
  private destroyed = false;
  private resolveDestroyed!: () => void;

  /**
   * @param initialFragment A URL fragment, see showFragment(). The view shows
   *   its target in place of the location in `initialTarget`.
   */
  constructor(
    parent: HTMLElement,
    imageResourcesPath: string,
    readonly loadingTask: PDFDocumentLoadingTask,
    readonly pdfDocument: PDFDocumentProxy,
    initialTarget: ViewTarget,
    staging: boolean,
    history: NavigationHistory,
    initialFragment: string | null = null,
  ) {
    this.whenDestroyed = new Promise((resolve) => (this.resolveDestroyed = resolve));
    this.container = document.createElement("div");
    this.container.className = "pr-viewer-container";
    this.container.classList.toggle("pr-staging", staging);
    this.container.tabIndex = 0;
    const viewerElement = document.createElement("div");
    viewerElement.className = "pdfViewer";
    this.container.append(viewerElement);
    parent.append(this.container);

    this.linkService = new LinkService({
      eventBus: this.eventBus,
      externalLinkTarget: LinkTarget.BLANK,
      externalLinkRel: "noopener noreferrer nofollow",
    });
    this.findController = new PDFFindController({
      eventBus: this.eventBus,
      linkService: this.linkService,
      updateMatchesCountOnProgress: true,
    });
    this.viewer = new PDFViewer({
      container: this.container,
      viewer: viewerElement,
      eventBus: this.eventBus,
      linkService: this.linkService,
      findController: this.findController,
      textLayerMode: 1,
      annotationMode: AnnotationMode.ENABLE_FORMS,
      imageResourcesPath,
    });
    this.linkService.setViewer(this.viewer);

    this.eventBus.on("updateviewarea", (event: { location: ViewLocation }) => {
      const { pageNumber, left, top } = event.location;
      this.location = { pageNumber, left, top };
    });

    // pdf.js creates all page elements before "pagesinit" and starts to render
    // after it. Restoring the zoom and scroll position here means that the
    // first pages rendered are the right ones.
    let jump: Promise<void> = Promise.resolve();
    this.pagesInit = new Promise((resolve) => {
      this.eventBus.on(
        "pagesinit",
        () => {
          this.restore(initialTarget);
          if (initialFragment !== null) {
            jump = this.showFragment(initialFragment);
          }
          resolve();
        },
        { once: true },
      );
    });
    this.initialPosition = this.pagesInit.then(() => jump);
    // PDFLinkService records the position before each jump in the history.
    // The jump to the initial fragment replaces the initial position, as in a
    // browser that opens a URL with a fragment, so it is not recorded.
    if (initialFragment === null) {
      this.linkService.setHistory(history);
    } else {
      void this.initialPosition.then(() => this.linkService.setHistory(history));
    }

    for (const type of ["wheel", "keydown", "pointerdown", "touchstart"]) {
      this.container.addEventListener(type, () => (this.userInteracted = true), { passive: true });
    }

    this.viewer.setDocument(pdfDocument);
    this.linkService.setDocument(pdfDocument, null);
  }

  get numPages(): number {
    return this.pdfDocument.numPages;
  }

  /** Sets zoom and scroll position. Clamps the page to the document length. */
  restore(target: ViewTarget): void {
    if (this.destroyed || this.viewer.pagesCount === 0) {
      return;
    }
    if (this.viewer.currentScaleValue !== target.scale) {
      this.viewer.currentScaleValue = target.scale;
    }
    const location = target.location;
    if (!location) {
      return;
    }
    if (location.pageNumber <= this.viewer.pagesCount) {
      this.viewer.scrollPageIntoView({
        pageNumber: location.pageNumber,
        destArray: [null, { name: "XYZ" }, location.left, location.top, null],
        allowNegativeOffset: true,
        ignoreDestinationZoom: true,
      });
    } else {
      // The document got shorter: show the last page.
      this.viewer.currentPageNumber = this.viewer.pagesCount;
    }
  }

  /**
   * Shows the target of a URL fragment as the pdf.js viewer does for
   * "file.pdf#fragment", for example "page=5&zoom=150", "nameddest=intro" or
   * a named destination. For the parameters "search" and "pagemode",
   * setHash() only sends the events "findfromurlhash" and "pagemode", which
   * main.ts handles. Resolves when the view is at the target and `location`
   * is up to date.
   */
  async showFragment(fragment: string): Promise<void> {
    this.linkService.setHash(fragment);
    // The jump fails if the document is destroyed while pdf.js looks up a
    // named destination.
    await this.linkService.lastJump.catch(() => undefined);
    if (!this.destroyed) {
      // Report the new location now, not after the next scroll event.
      this.viewer.update();
    }
  }

  /** Resolves when pdf.js created the page elements. */
  whenPagesInitialized(): Promise<void> {
    return this.pagesInit;
  }

  /**
   * Resolves when the view shows its initial position: after "pagesinit",
   * and with an initial fragment, after the jump to its target.
   */
  whenAtInitialPosition(): Promise<void> {
    return this.initialPosition;
  }

  /**
   * Resolves when pdf.js knows the size of every page. Until then pages that
   * were not loaded yet have the size of page 1, so positions can still move.
   */
  whenAllPagesLoaded(): Promise<void> {
    return (this.viewer.pagesPromise ?? Promise.resolve()).then(
      () => undefined,
      () => undefined,
    );
  }

  /** Resolves when every page in the visible area has finished rendering. */
  whenVisiblePagesRendered(): Promise<void> {
    return new Promise((resolve) => {
      const check = () => {
        if (this.destroyed || this.visiblePagesRendered()) {
          this.eventBus.off("pagerendered", check);
          resolve();
        }
      };
      this.eventBus.on("pagerendered", check);
      check();
    });
  }

  private visiblePagesRendered(): boolean {
    const visible = (this.viewer as unknown as { _getVisiblePages(): VisiblePages })._getVisiblePages();
    return visible.views.length > 0 && visible.views.every((v) => v.view.renderingState === RenderingStates.FINISHED);
  }

  destroy(): void {
    if (this.destroyed) {
      return;
    }
    this.destroyed = true;
    this.resolveDestroyed();
    this.viewer.setDocument(null as unknown as PDFDocumentProxy);
    this.linkService.setDocument(null);
    this.container.remove();
    void this.loadingTask.destroy();
  }
}
