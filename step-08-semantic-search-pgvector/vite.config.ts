// `cf dev`, `cf build` and `cf deploy` build the Worker with Vite and
// Cloudflare's Vite plugin, which reads cloudflare.config.ts.
import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [cloudflare()],
});
