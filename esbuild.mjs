// Builds the extension host bundle and the webview bundle, and copies the
// pdf.js runtime files (worker, CSS, images, CMaps, fonts, wasm) to dist/.
import * as esbuild from "esbuild";
import { cpSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(fileURLToPath(import.meta.url));
const watch = process.argv.includes("--watch");
const production = process.argv.includes("--production");

// The legacy build of pdf.js contains polyfills. The modern build calls APIs
// (for example Map.prototype.getOrInsertComputed) that older Electron versions
// of VS Code do not have.
const pdfjsRoot = join(root, "node_modules", "pdfjs-dist");
const pdfjsLegacy = join(pdfjsRoot, "legacy");
const outWebview = join(root, "dist", "webview");

function copyPdfjsAssets() {
  rmSync(outWebview, { recursive: true, force: true });
  mkdirSync(outWebview, { recursive: true });
  cpSync(join(pdfjsLegacy, "build", "pdf.worker.min.mjs"), join(outWebview, "pdf.worker.min.mjs"));
  cpSync(join(pdfjsLegacy, "web", "pdf_viewer.css"), join(outWebview, "pdf_viewer.css"));
  cpSync(join(pdfjsLegacy, "web", "images"), join(outWebview, "images"), { recursive: true });
  cpSync(join(pdfjsRoot, "cmaps"), join(outWebview, "cmaps"), { recursive: true });
  cpSync(join(pdfjsRoot, "standard_fonts"), join(outWebview, "standard_fonts"), { recursive: true });
  cpSync(join(pdfjsRoot, "wasm"), join(outWebview, "wasm"), {
    recursive: true,
    filter: (src) => !/quickjs/.test(src), // PDF JavaScript is not executed.
  });
  cpSync(join(root, "webview", "viewer.css"), join(outWebview, "viewer.css"));
  // pdf.js is under the Apache License 2.0, which requires the license text
  // in every redistribution.
  cpSync(join(pdfjsRoot, "LICENSE"), join(outWebview, "LICENSE-pdfjs.txt"));
}

/** @type {esbuild.BuildOptions} */
const extensionOptions = {
  entryPoints: [join(root, "src", "extension.ts")],
  outfile: join(root, "dist", "extension.js"),
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "node20",
  external: ["vscode"],
  sourcemap: !production,
  minify: production,
  logLevel: "info",
};

/**
 * The webview (main.js, with pdf.js) and the script of the print page that
 * the extension opens in the browser (print.js, without pdf.js).
 * @type {esbuild.BuildOptions}
 */
const webviewOptions = {
  entryPoints: {
    main: join(root, "webview", "main.ts"),
    print: join(root, "webview", "print.ts"),
  },
  outdir: outWebview,
  bundle: true,
  platform: "browser",
  format: "esm",
  target: "chrome114",
  sourcemap: !production,
  minify: production,
  logLevel: "info",
  alias: {
    "pdfjs-dist": join(pdfjsLegacy, "build", "pdf.mjs"),
    "pdfjs-dist/web/pdf_viewer.mjs": join(pdfjsLegacy, "web", "pdf_viewer.mjs"),
  },
  plugins: [
    {
      name: "copy-viewer-css",
      setup(build) {
        build.onEnd(() => cpSync(join(root, "webview", "viewer.css"), join(outWebview, "viewer.css")));
      },
    },
  ],
};

copyPdfjsAssets();

if (watch) {
  const contexts = await Promise.all([esbuild.context(extensionOptions), esbuild.context(webviewOptions)]);
  await Promise.all(contexts.map((ctx) => ctx.watch()));
} else {
  await Promise.all([esbuild.build(extensionOptions), esbuild.build(webviewOptions)]);
}
