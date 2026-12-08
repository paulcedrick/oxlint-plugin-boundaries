import { describe, expect, it } from "bun:test";

import { compileConfig, deriveWorkspaceScope, deriveWorkspaceScopes } from "../src/config.ts";
import type { CompiledBoundaries } from "../src/config.ts";
import { evaluate } from "../src/engine.ts";

function validRaw(): Record<string, unknown> {
  return {
    elements: [
      { type: "api-http", pattern: "apps/api/src/http/**" },
      { type: "api", pattern: "apps/api/**" },
      { type: "api-client", pattern: "apps/api-client/**" },
      { type: "core", pattern: "packages/core/**" },
    ],
    rules: [
      { from: "api", allow: ["core"] },
      { from: "api-http", allow: ["api", "core"] },
      {
        from: "api-client",
        allow: ["core"],
        importKind: "type",
        message: "api-client may import core only as `import type`.",
      },
    ],
    workspaceScope: "@scope/",
  };
}

describe("config: compileConfig — shape", () => {
  it("returns the compiled-config surface rules consume", () => {
    const c: CompiledBoundaries = compileConfig(validRaw());
    expect(Array.isArray(c.elements)).toBe(true);
    expect(c.table.ELEMENTS).toBe(c.elements);
    expect(c.table.ALLOW).toBeDefined();
    expect(c.table.TYPE_ONLY_ALLOW).toBeDefined();
    expect(c.table.DISALLOW).toBeDefined();
    expect(c.default).toBe("disallow");
    expect(Array.isArray(c.ignore)).toBe(true);
    expect(c.workspaceScope).toBe("@scope/");
    expect(c.workspaceScopes).toEqual(["@scope/"]);
    expect(c.aliases).toEqual([]);
    expect(typeof c.messageFor).toBe("function");
  });
});

describe("config: element pattern compiler", () => {
  it("compiles `dir/**` into a working matcher", () => {
    const c = compileConfig(validRaw());
    const core = c.elements.find((e) => e.type === "core");
    expect(core?.test("packages/core/index.ts")).toBe(true);
  });

  it("classifies a path EQUAL to the package dir (no trailing slash)", () => {
    const c = compileConfig(validRaw());
    const core = c.elements.find((e) => e.type === "core");
    expect(core?.test("packages/core")).toBe(true);
  });

  it("does NOT let a sibling dir match (apps/api must not swallow apps/api-client)", () => {
    const c = compileConfig(validRaw());
    const api = c.elements.find((e) => e.type === "api");
    expect(api?.test("apps/api-client/src/x.ts")).toBe(false);
    expect(api?.test("apps/api/src/x.ts")).toBe(true);
  });

  it("respects first-match-wins ordering via the engine table (specific before parent)", () => {
    const c = compileConfig(validRaw());
    const firstMatch = c.elements.find((e) => e.test("apps/api/src/http/app.ts"));
    expect(firstMatch?.type).toBe("api-http");
  });

  it("supports a bare directory pattern (no trailing /**)", () => {
    const c = compileConfig({
      elements: [{ type: "core", pattern: "packages/core" }],
      rules: [],
      workspaceScope: "@scope/",
    });
    const core = c.elements[0];
    expect(core?.test("packages/core")).toBe(true);
    expect(core?.test("packages/core/index.ts")).toBe(true);
    expect(core?.test("packages/core-utils/x.ts")).toBe(false);
  });

  it("supports wildcard segments (`*` and `**`) inside element patterns", () => {
    const c = compileConfig({
      elements: [
        { type: "data-access", pattern: "libs/*/data-access/*/src/**" },
        { type: "deep-feature", pattern: "libs/**/feature/src/**" },
      ],
      rules: [],
    });
    const dataAccess = c.elements[0];
    expect(dataAccess?.test("libs/platform/data-access/audit-log/src/index.ts")).toBe(true);
    expect(dataAccess?.test("libs/platform/data-access/audit-log/src")).toBe(true);
    expect(dataAccess?.test("libs/platform/ui/button/src/index.ts")).toBe(false);

    const deepFeature = c.elements[1];
    expect(deepFeature?.test("libs/a/b/feature/src/index.ts")).toBe(true);
    expect(deepFeature?.test("libs/feature/src/index.ts")).toBe(true);
  });

  it("supports multiple patterns (`string[]`) for a single element type", () => {
    const c = compileConfig({
      elements: [{ type: "shared", pattern: ["packages/shared/**", "libs/common/**"] }],
      rules: [],
    });
    const shared = c.elements[0];
    expect(shared?.test("packages/shared/src/a.ts")).toBe(true);
    expect(shared?.test("libs/common/index.ts")).toBe(true);
    expect(shared?.test("apps/web/index.ts")).toBe(false);
  });

  it("escapes regex metacharacters in the literal portion", () => {
    const c = compileConfig({
      elements: [{ type: "dot", pattern: "packages/a.b/**" }],
      rules: [],
      workspaceScope: "@scope/",
    });
    const dot = c.elements[0];
    expect(dot?.test("packages/a.b/x.ts")).toBe(true);
    expect(dot?.test("packages/axb/x.ts")).toBe(false);
  });
});

describe("config: rules normalize into ALLOW / TYPE_ONLY_ALLOW / DISALLOW", () => {
  it("puts value rules (no importKind) into ALLOW", () => {
    const c = compileConfig(validRaw());
    expect(c.table.ALLOW.api).toEqual(new Set(["core"]));
    expect(c.table.ALLOW["api-http"]).toEqual(new Set(["api", "core"]));
  });

  it("puts an importKind:'type' rule ONLY into TYPE_ONLY_ALLOW", () => {
    const c = compileConfig(validRaw());
    expect(c.table.TYPE_ONLY_ALLOW["api-client"]).toEqual(new Set(["core"]));
    expect(c.table.ALLOW["api-client"]).toBeUndefined();
  });

  it("treats importKind:'value' on allow the same as omitting importKind", () => {
    const c = compileConfig({
      elements: [
        { type: "a", pattern: "a/**" },
        { type: "b", pattern: "b/**" },
      ],
      rules: [{ from: "a", allow: ["b"], importKind: "value" }],
      workspaceScope: "@scope/",
    });
    expect(c.table.ALLOW.a).toEqual(new Set(["b"]));
    expect(c.table.TYPE_ONLY_ALLOW.a).toBeUndefined();
  });

  it("supports `from: string[]` across multiple source element types", () => {
    const c = compileConfig({
      elements: [
        { type: "web", pattern: "apps/web/**" },
        { type: "mobile", pattern: "apps/mobile/**" },
        { type: "schemas", pattern: "packages/schemas/**" },
      ],
      rules: [{ from: ["web", "mobile"], allow: ["schemas"] }],
    });
    expect(c.table.ALLOW.web).toEqual(new Set(["schemas"]));
    expect(c.table.ALLOW.mobile).toEqual(new Set(["schemas"]));
  });

  it("normalizes `disallow` rules into DISALLOW / VALUE_DISALLOW / TYPE_DISALLOW", () => {
    const c = compileConfig({
      elements: [
        { type: "web", pattern: "apps/web/**" },
        { type: "db", pattern: "packages/db/**" },
        { type: "api", pattern: "apps/api/**" },
        { type: "secret", pattern: "packages/secret/**" },
      ],
      rules: [
        { from: "web", disallow: ["db"], message: "web must never touch db" },
        { from: "web", disallow: ["api"], importKind: "value" },
        { from: "web", disallow: ["secret"], importKind: "type" },
      ],
      default: "allow",
    });
    expect(c.table.DISALLOW?.web).toEqual(new Set(["db"]));
    expect(c.table.VALUE_DISALLOW?.web).toEqual(new Set(["api"]));
    expect(c.table.TYPE_DISALLOW?.web).toEqual(new Set(["secret"]));
    expect(c.messageFor("web", "db")).toBe("web must never touch db");
  });

  it("unions multiple rules with the same `from` instead of overwriting", () => {
    const c = compileConfig({
      elements: [
        { type: "a", pattern: "a/**" },
        { type: "b", pattern: "b/**" },
        { type: "d", pattern: "d/**" },
      ],
      rules: [
        { from: "a", allow: ["b"] },
        { from: "a", allow: ["d"] },
      ],
      workspaceScope: "@scope/",
    });
    expect(c.table.ALLOW.a).toEqual(new Set(["b", "d"]));
  });

  it("lets the same `from` populate both maps independently (value + type rules)", () => {
    const c = compileConfig({
      elements: [
        { type: "a", pattern: "a/**" },
        { type: "b", pattern: "b/**" },
        { type: "d", pattern: "d/**" },
      ],
      rules: [
        { from: "a", allow: ["b"] },
        { from: "a", allow: ["d"], importKind: "type" },
      ],
      workspaceScope: "@scope/",
    });
    expect(c.table.ALLOW.a).toEqual(new Set(["b"]));
    expect(c.table.TYPE_ONLY_ALLOW.a).toEqual(new Set(["d"]));
  });
});

describe("config: end-to-end with the engine", () => {
  it("feeds the compiled table into evaluate() for allow / deny / type-only / self", () => {
    const { table } = compileConfig(validRaw());
    expect(evaluate("api", "core", false, table).reason).toBe("value-allow");
    expect(evaluate("core", "api", false, table).allowed).toBe(false);
    expect(evaluate("api-client", "core", true, table).reason).toBe("type-allow");
    expect(evaluate("api-client", "core", false, table).allowed).toBe(false);
    expect(evaluate("api", "api", false, table).reason).toBe("self");
  });

  it("evaluates explicit disallow rules under default:'allow'", () => {
    const { table, default: dflt } = compileConfig({
      elements: [
        { type: "web", pattern: "apps/web/**" },
        { type: "db", pattern: "packages/db/**" },
        { type: "api", pattern: "apps/api/**" },
        { type: "schemas", pattern: "packages/schemas/**" },
      ],
      rules: [
        { from: "web", disallow: ["db"] },
        { from: "web", disallow: ["api"], importKind: "value" },
      ],
      default: "allow",
    });
    expect(evaluate("web", "schemas", false, table, dflt)).toEqual({
      allowed: true,
      reason: "default-allow",
    });
    expect(evaluate("web", "db", false, table, dflt).allowed).toBe(false);
    expect(evaluate("web", "db", true, table, dflt).allowed).toBe(false);
    expect(evaluate("web", "api", false, table, dflt).allowed).toBe(false);
    expect(evaluate("web", "api", true, table, dflt).allowed).toBe(true);
  });
});

describe("config: default & ignore & aliases", () => {
  it("defaults `default` to 'disallow' when omitted and honors explicit 'allow'", () => {
    const raw = validRaw();
    delete raw.default;
    expect(compileConfig(raw).default).toBe("disallow");
    expect(compileConfig({ ...validRaw(), default: "allow" }).default).toBe("allow");
  });

  it("compiles ignore globs into matchers and defaults to empty", () => {
    const c = compileConfig({
      ...validRaw(),
      ignore: ["**/*.test.ts", "packages/core/**"],
    });
    expect(c.ignore.length).toBe(2);
    expect(c.ignore.some((m) => m.test("apps/api/src/x.test.ts"))).toBe(true);
    expect(c.ignore.some((m) => m.test("packages/core/index.ts"))).toBe(true);
    expect(c.ignore.some((m) => m.test("packages/core"))).toBe(true);

    const raw = validRaw();
    delete raw.ignore;
    expect(compileConfig(raw).ignore).toEqual([]);
  });

  it("normalizes and sorts aliases longest-prefix-first", () => {
    const c = compileConfig({
      ...validRaw(),
      aliases: {
        "@/": "./src",
        "@/features/": "src/features/",
      },
    });
    expect(c.aliases).toEqual([
      { prefix: "@/features/", target: "src/features/" },
      { prefix: "@/", target: "src/" },
    ]);
  });
});

describe("config: messageFor", () => {
  it("returns the configured per-edge message or undefined", () => {
    const c = compileConfig(validRaw());
    expect(c.messageFor("api-client", "core")).toBe(
      "api-client may import core only as `import type`.",
    );
    expect(c.messageFor("api", "core")).toBeUndefined();
  });
});

describe("config: workspaceScope & single-package support", () => {
  it("uses an explicit string or string[] workspaceScope", () => {
    expect(compileConfig(validRaw()).workspaceScope).toBe("@scope/");
    expect(compileConfig(validRaw()).workspaceScopes).toEqual(["@scope/"]);

    const multi = compileConfig({ ...validRaw(), workspaceScope: ["@acme/", "@shared/"] });
    expect(multi.workspaceScope).toBe("@acme/");
    expect(multi.workspaceScopes).toEqual(["@acme/", "@shared/"]);
  });

  it("derives single or multiple scopes from discovered package names when omitted", () => {
    const raw = validRaw();
    delete raw.workspaceScope;
    const single = compileConfig(raw, {
      packageNames: ["@acme/core", "@acme/api", "@acme/api-client"],
    });
    expect(single.workspaceScope).toBe("@acme/");
    expect(single.workspaceScopes).toEqual(["@acme/"]);

    const multi = compileConfig(raw, {
      packageNames: ["@acme/core", "@shared/ui"],
    });
    expect(multi.workspaceScope).toBe("@acme/");
    expect(multi.workspaceScopes).toEqual(["@acme/", "@shared/"]);
  });

  it("allows omitting workspaceScope in single-package or unscoped repos", () => {
    const raw = validRaw();
    delete raw.workspaceScope;
    const c = compileConfig(raw);
    expect(c.workspaceScope).toBeNull();
    expect(c.workspaceScopes).toEqual([]);
  });

  it("deriveWorkspaceScope and deriveWorkspaceScopes behave accurately", () => {
    expect(deriveWorkspaceScope(["@acme/core", "@acme/api"])).toBe("@acme/");
    expect(deriveWorkspaceScope(["@acme/core", "@other/api"])).toBeNull();
    expect(deriveWorkspaceScope(["plain", "core"])).toBeNull();
    expect(deriveWorkspaceScope([])).toBeNull();

    expect(deriveWorkspaceScopes(["@acme/core", "@other/api", "plain"])).toEqual([
      "@acme/",
      "@other/",
    ]);
    expect(deriveWorkspaceScopes([])).toEqual([]);
  });
});

describe("config: validation errors (actionable, specific)", () => {
  it("rejects a non-object config", () => {
    expect(() => compileConfig(null)).toThrow(/settings\.boundaries/);
    expect(() => compileConfig(42)).toThrow(/settings\.boundaries/);
  });

  it("rejects missing or empty `elements`", () => {
    expect(() => compileConfig({ rules: [], workspaceScope: "@s/" })).toThrow(/elements/);
    expect(() => compileConfig({ elements: [], rules: [], workspaceScope: "@s/" })).toThrow(
      /elements.*non-empty|non-empty.*elements/,
    );
  });

  it("rejects an element missing `type` or `pattern`", () => {
    expect(() =>
      compileConfig({
        elements: [{ pattern: "a/**" }],
        rules: [],
      }),
    ).toThrow(/type/);
    expect(() =>
      compileConfig({
        elements: [{ type: "a" }],
        rules: [],
      }),
    ).toThrow(/pattern/);
    expect(() =>
      compileConfig({
        elements: [{ type: "a", pattern: [] }],
        rules: [],
      }),
    ).toThrow(/pattern/);
  });

  it("rejects overly broad element patterns like `**` or `*`", () => {
    expect(() =>
      compileConfig({
        elements: [{ type: "a", pattern: "**" }],
        rules: [],
      }),
    ).toThrow(/too broad/);
    expect(() =>
      compileConfig({
        elements: [{ type: "a", pattern: "*" }],
        rules: [],
      }),
    ).toThrow(/too broad/);
  });

  it("rejects a rule missing `from` or both `allow` and `disallow`", () => {
    expect(() =>
      compileConfig({
        elements: [{ type: "a", pattern: "a/**" }],
        rules: [{ allow: ["a"] }],
      }),
    ).toThrow(/from/);
    expect(() =>
      compileConfig({
        elements: [{ type: "a", pattern: "a/**" }],
        rules: [{ from: "a" }],
      }),
    ).toThrow(/allow.*disallow/);
  });

  it("rejects unknown element types in rule.from, rule.allow, and rule.disallow", () => {
    expect(() =>
      compileConfig({
        elements: [{ type: "a", pattern: "a/**" }],
        rules: [{ from: "ghost", allow: ["a"] }],
      }),
    ).toThrow(/ghost/);
    expect(() =>
      compileConfig({
        elements: [{ type: "a", pattern: "a/**" }],
        rules: [{ from: "a", allow: ["ghost"] }],
      }),
    ).toThrow(/ghost/);
    expect(() =>
      compileConfig({
        elements: [{ type: "a", pattern: "a/**" }],
        rules: [{ from: "a", disallow: ["ghost"] }],
      }),
    ).toThrow(/ghost/);
  });

  it("rejects bad importKind, default, duplicate element type, workspaceScope, and aliases", () => {
    expect(() =>
      compileConfig({
        elements: [
          { type: "a", pattern: "a/**" },
          { type: "b", pattern: "b/**" },
        ],
        rules: [{ from: "a", allow: ["b"], importKind: "typeof" }],
      }),
    ).toThrow(/importKind/);
    expect(() => compileConfig({ ...validRaw(), default: "maybe" })).toThrow(/default/);
    expect(() =>
      compileConfig({
        elements: [
          { type: "a", pattern: "a/**" },
          { type: "a", pattern: "a2/**" },
        ],
        rules: [],
      }),
    ).toThrow(/duplicate|a/);
    expect(() => compileConfig({ ...validRaw(), workspaceScope: "" })).toThrow(/workspaceScope/);
    expect(() => compileConfig({ ...validRaw(), workspaceScope: [] })).toThrow(/workspaceScope/);
    expect(() => compileConfig({ ...validRaw(), aliases: "bad" })).toThrow(/aliases/);
  });
});
