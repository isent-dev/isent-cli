import { defineConfig } from "tsdown";

export default defineConfig({
  entry: {
    index: "src/index.ts",
    cli: "src/cli.ts",
  },
  format: ["esm"],
  platform: "node",
  target: "node18",
  dts: true,
  clean: true,
  fixedExtension: false,
});
