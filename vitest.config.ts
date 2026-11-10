import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";

export default defineConfig({
  test: {
    projects: [
      {
        plugins: [react()],
        test: {
          name: "desktop",
          environment: "jsdom",
          globals: true,
          setupFiles: ["src/test/setup.ts"],
          include: ["src/**/*.test.{ts,tsx}"],
        },
      },
      // The terminal program (node environment, Tauri modules aliased to its shim).
      "cli/vitest.config.ts",
    ],
  },
});
