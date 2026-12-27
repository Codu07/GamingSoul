import { resolve } from "node:path";
import { defineConfig } from "vite";

// Share only the model catalog with the UI, not the CLI's local configuration.
export default defineConfig({
  server: {
    fs: {
      allow: [".", "../node_modules", "../config/models.json"]
        .map(path => resolve(import.meta.dirname, path)),
    },
  },
});
