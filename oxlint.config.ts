import { defineConfig } from "oxlint";
import type { BoundariesSettings } from "./src/index.ts";

// Dogfood this very plugin against its own layered architecture:
//   discover (leaf) <- engine <- config (type-only) <- entry (src/index.ts)
const boundaries: BoundariesSettings = {
  elements: [
    { type: "discover", pattern: "src/discover.*" },
    { type: "engine", pattern: "src/engine.*" },
    { type: "config", pattern: "src/config.*" },
    { type: "entry", pattern: "src/index.*" },
  ],
  rules: [
    { from: "engine", allow: ["discover"] },
    {
      from: "config",
      allow: ["engine"],
      importKind: "type",
      message: "config.ts must stay pure and only import types from engine.ts.",
    },
    { from: "entry", allow: ["config", "discover", "engine"] },
  ],
  default: "disallow",
  ignore: ["test/**"],
};

export default defineConfig({
  jsPlugins: ["./dist/index.js"],
  ignorePatterns: ["dist/**", "node_modules/**"],
  settings: {
    boundaries,
  },
  rules: {
    "boundaries/element-types": "error",
    "boundaries/no-unknown": "error",
  },
});
