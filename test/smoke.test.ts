import { describe, expect, it } from "bun:test";

// Smoke test — the package's load-time contract.
//
// Asserts the SHIPPED public API: the default export is a valid oxlint
// plugin object named `boundaries` exposing both rules with Oxlint's
// `createOnce` API and ESLint-compatible `create` (via `eslintCompatPlugin`).

describe("oxlint-plugin-boundaries: public entry", () => {
  it("default-exports an oxlint plugin named 'boundaries'", async () => {
    const mod = await import("../src/index.ts");
    const plugin = mod.default;

    expect(plugin).toBeDefined();
    expect(plugin.meta?.name).toBe("boundaries");
  });

  it("registers the element-types and no-unknown rules", async () => {
    const mod = await import("../src/index.ts");
    const plugin = mod.default;

    const ruleIds = Object.keys(plugin.rules ?? {});
    expect(ruleIds).toContain("element-types");
    expect(ruleIds).toContain("no-unknown");
  });

  it("exposes createOnce (Oxlint) and create (ESLint compat) on each rule", async () => {
    const mod = await import("../src/index.ts");
    const plugin = mod.default;

    for (const id of ["element-types", "no-unknown"] as const) {
      const rule = (plugin.rules as Record<string, { createOnce?: unknown; create?: unknown }>)[id];
      expect(typeof rule?.createOnce).toBe("function");
      expect(typeof rule?.create).toBe("function");
    }
  });
});
