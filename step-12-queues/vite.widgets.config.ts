// The widget build: one React widget -> one self-contained HTML file.
//
// Kept apart from vite.config.ts (the Worker's build, with Cloudflare's
// plugin): widgets run in the host's sandboxed iframe, not in the Worker.
// scripts/build-widgets.ts calls this once per folder in widgets/.
//
// Why a single file: MCP Apps hosts block every outside origin by default
// (we declare no CSP domains), so a widget that loads a script or stylesheet
// from anywhere renders blank. vite-plugin-singlefile inlines all JS and CSS
// into index.html, and the server serves that one string as a ui:// resource.
import react from "@vitejs/plugin-react";
import { join } from "node:path";
import type { InlineConfig } from "vite";
import { viteSingleFile } from "vite-plugin-singlefile";

export const WIDGETS_DIR = join(import.meta.dirname, "widgets");
export const WIDGETS_OUT_DIR = join(import.meta.dirname, "dist", "widgets");

/** The Vite config for one widget, widgets/<name>/index.html -> dist/widgets/<name>/index.html. */
export function widgetConfig(name: string): InlineConfig {
  return {
    // Never read vite.config.ts: that one builds the Worker.
    configFile: false,
    root: join(WIDGETS_DIR, name),
    logLevel: "warn",
    plugins: [react(), viteSingleFile({ removeViteModuleLoader: true })],
    build: {
      outDir: join(WIDGETS_OUT_DIR, name),
      emptyOutDir: true,
      target: "es2022",
      // Inline every asset, whatever its size: there is nowhere else to load it from.
      assetsInlineLimit: Number.MAX_SAFE_INTEGER,
      cssCodeSplit: false,
      reportCompressedSize: false,
    },
  };
}
