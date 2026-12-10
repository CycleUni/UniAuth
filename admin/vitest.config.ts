import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: { alias: { "@web": fileURLToPath(new URL("../web/src", import.meta.url)) } },
  test: { include: ["test/**/*.test.ts"] },
});
