import { resolve } from "node:path";
import { defineConfig } from "vite";

// Allow the shared catalog and sample images, without exposing the CLI's local configuration.
export default defineConfig({
  server: {
    fs: {
      allow: [".", "../node_modules", "../fixtures", "../config/models.json"]
        .map(path => resolve(import.meta.dirname, path)),
    },
  },
});
