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
 * One pdf.js viewer for one loaded document, in its own scroll container.
 * A reload creates a second DocView, renders it hidden behind the current
 * one, and then swaps the two (see main.ts).
 */
export class DocView {
  readonly container: HTMLDivElement;
  readonly eventBus = new EventBus();
  readonly linkService: PDFLinkService;
  readonly findController: PDFFindController;
  readonly viewer: PDFViewer;
  /** Last location from "updateviewarea". */
  location: ViewLocation | null = null;
  /** The user scrolled, clicked or typed in this view. */
  userInteracted = false;

  private readonly pagesInit: Promise<void>;
  private destroyed = false;

  constructor(
    parent: HTMLElement,
    imageResourcesPath: string,
    readonly loadingTask: PDFDocumentLoadingTask,
    readonly pdfDocument: PDFDocumentProxy,
    initialTarget: ViewTarget,
    staging: boolean,
    history: NavigationHistory,
  ) {
    this.container = document.createElement("div");
    this.container.className = "pr-viewer-container";
    this.container.classList.toggle("pr-staging", staging);
    this.container.tabIndex = 0;
    const viewerElement = document.createElement("div");
    viewerElement.className = "pdfViewer";
    this.container.append(viewerElement);
    parent.append(this.container);

    this.linkService = new PDFLinkService({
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
    // PDFLinkService records the position before each jump in the history.
    this.linkService.setHistory(history);

    this.eventBus.on("updateviewarea", (event: { location: ViewLocation }) => {
      const { pageNumber, left, top } = event.location;
      this.location = { pageNumber, left, top };
    });

    // pdf.js creates all page elements before "pagesinit" and starts to render
    // after it. Restoring the zoom and scroll position here means that the
    // first pages rendered are the right ones.
    this.pagesInit = new Promise((resolve) => {
      this.eventBus.on(
        "pagesinit",
        () => {
          this.restore(initialTarget);
          resolve();
        },
        { once: true },
      );
    });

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

  /** Resolves when pdf.js created the page elements. */
  whenPagesInitialized(): Promise<void> {
    return this.pagesInit;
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
    this.viewer.setDocument(null as unknown as PDFDocumentProxy);
    this.linkService.setDocument(null);
    this.container.remove();
    void this.loadingTask.destroy();
  }
}
