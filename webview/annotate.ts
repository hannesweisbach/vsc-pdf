// Positions for new comments: the point of a click on a page, and the
// selected text of the text layer as quadrilaterals in PDF coordinates.

import type { PageViewport } from "./pdfjs";

/** The parts of a pdf.js PDFPageView that new comments use. */
export interface AnnotatePageView {
  div: HTMLElement;
  viewport: PageViewport;
}

/** The point of the page under a position of the window, in PDF coordinates. */
export function pdfPoint(pageView: AnnotatePageView, clientX: number, clientY: number): [number, number] {
  const rect = pageView.div.getBoundingClientRect();
  const x = clientX - rect.left - pageView.div.clientLeft;
  const y = clientY - rect.top - pageView.div.clientTop;
  const [px, py] = pageView.viewport.convertToPdfPoint(x, y) as number[];
  return [px, py];
}

/** The selected text of one page. */
export interface PageSelection {
  pageIndex: number;
  /** Groups of 8 numbers: top left, top right, bottom left, bottom right, as the PDF specification orders them. */
  quadPoints: number[];
  /** The lines of the selection, in window coordinates. */
  clientRects: DOMRect[];
}

/**
 * The text of `range` in the text layers of the pages, one rectangle per
 * line and page. Only text counts: the empty elements that pdf.js adds to
 * the text layer for the selection have no area.
 */
export function selectionByPage(range: Range, pageViewOf: (pageIndex: number) => AnnotatePageView | undefined): PageSelection[] {
  const rectsByPage = new Map<number, DOMRect[]>();
  for (const node of textNodes(range)) {
    const pageDiv = node.parentElement?.closest<HTMLElement>(".page");
    if (!pageDiv || !node.parentElement?.closest(".textLayer") || node.parentElement.closest(".endOfContent")) {
      continue;
    }
    const pageIndex = Number(pageDiv.dataset.pageNumber) - 1;
    const start = node === range.startContainer ? range.startOffset : 0;
    const end = node === range.endContainer ? range.endOffset : node.length;
    if (!Number.isInteger(pageIndex) || start >= end || !node.data.slice(start, end).trim()) {
      continue;
    }
    const part = document.createRange();
    part.setStart(node, start);
    part.setEnd(node, end);
    const rects = rectsByPage.get(pageIndex) ?? [];
    rects.push(...[...part.getClientRects()].filter((r) => r.width > 0.5 && r.height > 0.5));
    rectsByPage.set(pageIndex, rects);
  }
  const result: PageSelection[] = [];
  for (const [pageIndex, rects] of [...rectsByPage].sort((a, b) => a[0] - b[0])) {
    const pageView = pageViewOf(pageIndex);
    if (!pageView || rects.length === 0) {
      continue;
    }
    const lines = mergeLines(rects);
    const quadPoints: number[] = [];
    for (const r of lines) {
      for (const [x, y] of [
        [r.left, r.top],
        [r.right, r.top],
        [r.left, r.bottom],
        [r.right, r.bottom],
      ]) {
        quadPoints.push(...pdfPoint(pageView, x, y).map(round));
      }
    }
    result.push({ pageIndex, quadPoints, clientRects: lines });
  }
  return result;
}

function round(value: number): number {
  return Math.round(value * 100) / 100;
}

/** The text nodes that `range` touches, in document order. */
function textNodes(range: Range): Text[] {
  const root = range.commonAncestorContainer;
  if (root instanceof Text) {
    return [root];
  }
  const nodes: Text[] = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (range.intersectsNode(node)) {
      nodes.push(node as Text);
    }
  }
  return nodes;
}

/**
 * Joins the rectangles of a line: pdf.js has a span for each piece of text,
 * and a highlight with gaps between the pieces would look broken.
 */
function mergeLines(rects: DOMRect[]): DOMRect[] {
  const lines: DOMRect[] = [];
  for (const rect of [...rects].sort((a, b) => a.top - b.top || a.left - b.left)) {
    const line = lines.find((l) => {
      const overlap = Math.min(l.bottom, rect.bottom) - Math.max(l.top, rect.top);
      const gap = Math.max(l.left, rect.left) - Math.min(l.right, rect.right);
      return overlap > 0.5 * Math.min(l.height, rect.height) && gap < Math.max(rect.height, l.height);
    });
    if (line) {
      const left = Math.min(line.left, rect.left);
      const top = Math.min(line.top, rect.top);
      lines[lines.indexOf(line)] = new DOMRect(left, top, Math.max(line.right, rect.right) - left, Math.max(line.bottom, rect.bottom) - top);
    } else {
      lines.push(rect);
    }
  }
  return lines;
}
