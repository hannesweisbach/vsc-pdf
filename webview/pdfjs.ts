// pdfjs-dist/web/pdf_viewer.mjs reads the pdf.js API from globalThis.pdfjsLib
// when the module is evaluated. Import this module before pdf_viewer.mjs.
import * as pdfjsLib from "pdfjs-dist";

(globalThis as { pdfjsLib?: unknown }).pdfjsLib = pdfjsLib;

export * from "pdfjs-dist";
