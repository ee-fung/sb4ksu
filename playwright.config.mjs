import { defineConfig } from "@playwright/test";
import { tmpdir } from "node:os";
import path from "node:path";

export default defineConfig({
  fullyParallel: true,
  workers: "100%",
  outputDir: process.env.PLAYWRIGHT_OUTPUT_DIR || path.join(tmpdir(), "sb4ksu-webui"),
});
