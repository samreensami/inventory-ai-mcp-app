// npm run build:widgets -> builds every widget in widgets/ into dist/widgets/<name>/index.html
//
// Each folder in widgets/ with an index.html is one widget (widgets/shared/
// holds code they share and is not built on its own). The Worker imports the
// built files as strings (src/widgets/) and serves them as ui:// resources,
// so dev, test and deploy run this first (the pre* scripts in package.json).
//
// After building, it checks what the server is about to serve, and fails the
// build if a widget:
//   - is bigger than the budget (it is sent to the host on every render);
//   - still loads anything from outside (hosts block it, so it would render blank);
//   - names a client-specific API (window.openai, openai/* keys), because the
//     widgets must work the same in Claude and ChatGPT;
//   - writes HTML from strings in its own source (innerHTML and friends):
//     customer and product names are untrusted text and are only ever
//     rendered as React text, which escapes them.
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { build } from "vite";
import { WIDGETS_DIR, WIDGETS_OUT_DIR, widgetConfig } from "../vite.widgets.config.ts";

/**
 * Our own budget per widget, not a host limit. The fixed part is about 440 KB
 * minified: React DOM (~214 KB) and ext-apps with the MCP core and Zod it
 * bundles (~228 KB). It is sent once per render (gzipped over HTTP), never
 * into the model's context, so a widget's own code should stay small on top.
 */
const MAX_WIDGET_BYTES = 512_000;

/** In the built HTML: a script, stylesheet or image fetched from somewhere else. */
const OUTSIDE_LOADS = /<(?:script|link|img|iframe)\b[^>]*\b(?:src|href)\s*=\s*["']?(?!data:)[^"'\s>]+/i;
/** In the built HTML and the source: any mention of a client-specific API (window.openai, openai/* keys). */
const CLIENT_SPECIFIC = /\bopenai\b/i;
/**
 * In the widget source only. (React DOM's own code mentions innerHTML to
 * support dangerouslySetInnerHTML, so the built file can't be scanned for it.)
 */
const HTML_FROM_STRINGS =
  /\b(?:dangerouslySetInnerHTML|innerHTML|outerHTML|insertAdjacentHTML|createContextualFragment)\b|document\.write|\beval\s*\(|new\s+Function\s*\(/;

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return /\.(tsx?|html|css)$/.test(entry) ? [path] : [];
  });
}

/** Comments may explain the rules (like this file does); only code is checked. */
function withoutComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1").replace(/<!--[\s\S]*?-->/g, "");
}

const problems: string[] = [];

// 1. The source: no HTML from strings, nothing client-specific.
for (const file of existsSync(WIDGETS_DIR) ? sourceFiles(WIDGETS_DIR) : []) {
  const code = withoutComments(readFileSync(file, "utf8"));
  const where = relative(process.cwd(), file);
  if (HTML_FROM_STRINGS.test(code)) problems.push(`${where}: writes HTML from a string. Render text with React instead.`);
  if (CLIENT_SPECIFIC.test(code)) problems.push(`${where}: uses a client-specific API. Use @modelcontextprotocol/ext-apps only.`);
}

// 2. Build each widget.
const names = existsSync(WIDGETS_DIR)
  ? readdirSync(WIDGETS_DIR).filter((name) => name !== "shared" && existsSync(join(WIDGETS_DIR, name, "index.html")))
  : [];
if (names.length === 0) console.log("No widgets to build yet (no widgets/<name>/index.html).");

if (problems.length === 0) {
  for (const name of names) {
    await build(widgetConfig(name));

    // 3. What will be served.
    const out = join(WIDGETS_OUT_DIR, name, "index.html");
    const html = readFileSync(out, "utf8");
    const bytes = Buffer.byteLength(html);
    const extra = readdirSync(join(WIDGETS_OUT_DIR, name)).filter((file) => file !== "index.html");
    if (bytes > MAX_WIDGET_BYTES) problems.push(`${name}: ${bytes} bytes, over the ${MAX_WIDGET_BYTES}-byte budget.`);
    if (extra.length > 0) problems.push(`${name}: built extra files (${extra.join(", ")}); everything must be inlined.`);
    if (OUTSIDE_LOADS.test(html)) problems.push(`${name}: loads something from outside the file: ${OUTSIDE_LOADS.exec(html)?.[0]}`);
    if (CLIENT_SPECIFIC.test(html)) problems.push(`${name}: the build contains a client-specific API.`);
    console.log(`Built ${name}: ${(bytes / 1024).toFixed(1)} KB -> ${relative(process.cwd(), out)}`);
  }
}

if (problems.length > 0) {
  console.error(`Widget build failed:\n- ${problems.join("\n- ")}`);
  process.exit(1);
}
