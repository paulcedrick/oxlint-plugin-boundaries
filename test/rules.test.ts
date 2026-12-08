import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import plugin from "../src/index.ts";

// Rule-level tests driving each rule's `createOnce` directly with a realistic
// oxlint `Context` (including `meta.messages` formatting and `before()` skip
// semantics) over a real temp workspace on disk.

let root: string;
const allRoots: string[] = [];

function pkgAt(at: string, dir: string, name: string): void {
  mkdirSync(join(at, dir, "src"), { recursive: true });
  writeFileSync(join(at, dir, "package.json"), JSON.stringify({ name, version: "0.0.0" }));
  writeFileSync(join(at, dir, "src", "index.ts"), "export const x = 1;\n");
}

function makeWorkspace(): string {
  const r = mkdtempSync(join(tmpdir(), "oxb-rules-"));
  allRoots.push(r);
  writeFileSync(
    join(r, "package.json"),
    JSON.stringify({ name: "root", private: true, workspaces: ["packages/*"] }),
  );
  for (const [dir, name] of [
    ["packages/core", "@acme/core"],
    ["packages/db", "@acme/db"],
    ["packages/schemas", "@acme/schemas"],
    ["packages/web", "@acme/web"],
    ["packages/api", "@acme/api"],
    ["packages/api-client", "@acme/api-client"],
  ] as const) {
    pkgAt(r, dir, name);
  }
  return r;
}

beforeAll(() => {
  root = makeWorkspace();
});

afterAll(() => {
  for (const r of allRoots) rmSync(r, { recursive: true, force: true });
});

function baseConfig(): Record<string, unknown> {
  return {
    elements: [
      { type: "core", pattern: "packages/core/**" },
      { type: "db", pattern: "packages/db/**" },
      { type: "schemas", pattern: "packages/schemas/**" },
      { type: "web", pattern: "packages/web/**" },
      { type: "api", pattern: "packages/api/**" },
      { type: "api-client", pattern: "packages/api-client/**" },
    ],
    rules: [
      { from: "web", allow: ["api-client", "schemas"] },
      { from: "core", allow: ["db", "schemas"] },
      { from: "db", allow: ["schemas"] },
      { from: "api-client", allow: ["schemas"] },
      {
        from: "api-client",
        allow: ["api"],
        importKind: "type",
        message: "api-client may import api only as `import type`.",
      },
    ],
    default: "disallow",
    ignore: ["**/*.test.ts"],
    workspaceScope: "@acme/",
  };
}

function importNode(
  specifier: string,
  importKind: "value" | "type" = "value",
  specifiers: Array<{ type: string; importKind?: "value" | "type" }> = [],
): any {
  return {
    type: "ImportDeclaration",
    source: { type: "Literal", value: specifier },
    importKind,
    specifiers,
    range: [0, 0],
    start: 0,
    end: 0,
  };
}

function exportNamedNode(
  specifier: string | null,
  exportKind: "value" | "type" = "value",
  specifiers: Array<{ type: string; exportKind?: "value" | "type" }> = [],
): any {
  return {
    type: "ExportNamedDeclaration",
    source: specifier ? { type: "Literal", value: specifier } : null,
    exportKind,
    specifiers,
    range: [0, 0],
    start: 0,
    end: 0,
  };
}

function exportAllNode(specifier: string, exportKind: "value" | "type" = "value"): any {
  return {
    type: "ExportAllDeclaration",
    source: { type: "Literal", value: specifier },
    exportKind,
    range: [0, 0],
    start: 0,
    end: 0,
  };
}

function dynamicImportNode(specifier: string, template = false): any {
  return {
    type: "ImportExpression",
    source: template
      ? {
          type: "TemplateLiteral",
          expressions: [],
          quasis: [{ type: "TemplateElement", value: { cooked: specifier, raw: specifier } }],
        }
      : { type: "Literal", value: specifier },
    range: [0, 0],
    start: 0,
    end: 0,
  };
}

function requireCallNode(specifier: string): any {
  return {
    type: "CallExpression",
    callee: { type: "Identifier", name: "require" },
    arguments: [{ type: "Literal", value: specifier }],
    range: [0, 0],
    start: 0,
    end: 0,
  };
}

function tsImportEqualsNode(specifier: string, importKind: "value" | "type" = "value"): any {
  return {
    type: "TSImportEqualsDeclaration",
    moduleReference: {
      type: "TSExternalModuleReference",
      expression: { type: "Literal", value: specifier },
    },
    importKind,
    range: [0, 0],
    start: 0,
    end: 0,
  };
}

function tsImportTypeNode(specifier: string): any {
  return {
    type: "TSImportType",
    source: { type: "Literal", value: specifier },
    range: [0, 0],
    start: 0,
    end: 0,
  };
}

function formatReport(
  ruleMeta: { messages?: Record<string, string> } | undefined,
  d: { message?: string; messageId?: string; data?: Record<string, string> },
): string {
  if (typeof d.message === "string") return d.message;
  if (d.messageId && ruleMeta?.messages?.[d.messageId]) {
    let tpl = ruleMeta.messages[d.messageId] as string;
    for (const [k, v] of Object.entries(d.data ?? {})) {
      tpl = tpl.replaceAll(`{{${k}}}`, v);
    }
    return tpl;
  }
  return "";
}

function runRule(
  ruleId: "element-types" | "no-unknown",
  fromFile: string,
  node: { type: string },
  config: unknown = baseConfig(),
  atRoot: string = root,
): string[] {
  const messages: string[] = [];
  const rule = (
    plugin.rules as Record<
      string,
      { meta?: { messages?: Record<string, string> }; createOnce: (ctx: any) => any }
    >
  )[ruleId];
  if (!rule) throw new Error(`rule ${ruleId} not found`);
  const context = {
    id: `boundaries/${ruleId}`,
    filename: join(atRoot, fromFile),
    physicalFilename: join(atRoot, fromFile),
    cwd: atRoot,
    options: [],
    settings: config === null ? {} : { boundaries: config },
    report: (d: { message?: string; messageId?: string; data?: Record<string, string> }) => {
      messages.push(formatReport(rule.meta, d));
    },
  };
  const visitor = rule.createOnce(context);
  if (typeof visitor.before === "function") {
    const keep = visitor.before();
    if (keep === false) return messages;
  }
  visitor[node.type]?.(node);
  return messages;
}

describe("plugin shape (smoke parity)", () => {
  it("is named boundaries with both rules exposing createOnce and create", () => {
    expect(plugin.meta?.name).toBe("boundaries");
    const ids = Object.keys(plugin.rules);
    expect(ids).toContain("element-types");
    expect(ids).toContain("no-unknown");
    for (const id of ids) {
      expect(typeof (plugin.rules as any)[id].createOnce).toBe("function");
      expect(typeof (plugin.rules as any)[id].create).toBe("function");
    }
  });
});

describe("element-types: value edges", () => {
  it("allows a configured edge (web -> schemas)", () => {
    expect(
      runRule("element-types", "packages/web/src/index.ts", importNode("@acme/schemas")),
    ).toEqual([]);
  });

  it("allows web -> api-client", () => {
    expect(
      runRule("element-types", "packages/web/src/index.ts", importNode("@acme/api-client")),
    ).toEqual([]);
  });

  it("denies an unconfigured edge (web -> db)", () => {
    const msgs = runRule("element-types", "packages/web/src/index.ts", importNode("@acme/db"));
    expect(msgs.length).toBe(1);
    expect(msgs[0]).toContain("web");
    expect(msgs[0]).toContain("db");
    // Should NOT falsely suggest `import type` when type-only is also disallowed.
    expect(msgs[0]).not.toContain("import type");
  });

  it("denies core -> web (not allowed)", () => {
    expect(
      runRule("element-types", "packages/core/src/index.ts", importNode("@acme/web")).length,
    ).toBe(1);
  });

  it("allows self-imports (core -> core) via a relative path", () => {
    expect(runRule("element-types", "packages/core/src/index.ts", importNode("./helper"))).toEqual(
      [],
    );
  });

  it("ignores external dependencies (web -> zod)", () => {
    expect(runRule("element-types", "packages/web/src/index.ts", importNode("zod"))).toEqual([]);
  });
});

describe("element-types: type-only carve-out & inline type specifiers", () => {
  it("denies a VALUE import on a type-only edge (api-client -> api)", () => {
    const msgs = runRule(
      "element-types",
      "packages/api-client/src/index.ts",
      importNode("@acme/api", "value"),
    );
    expect(msgs.length).toBe(1);
  });

  it("allows an `import type` on a type-only edge (api-client -> api)", () => {
    expect(
      runRule("element-types", "packages/api-client/src/index.ts", importNode("@acme/api", "type")),
    ).toEqual([]);
  });

  it("allows inline type-only specifiers (`import { type Foo }`) on a type-only edge", () => {
    expect(
      runRule(
        "element-types",
        "packages/api-client/src/index.ts",
        importNode("@acme/api", "value", [
          { type: "ImportSpecifier", importKind: "type" },
          { type: "ImportSpecifier", importKind: "type" },
        ]),
      ),
    ).toEqual([]);
  });

  it("denies mixed inline specifiers (`import { type Foo, bar }`) on a type-only edge", () => {
    const msgs = runRule(
      "element-types",
      "packages/api-client/src/index.ts",
      importNode("@acme/api", "value", [
        { type: "ImportSpecifier", importKind: "type" },
        { type: "ImportSpecifier", importKind: "value" },
      ]),
    );
    expect(msgs.length).toBe(1);
  });

  it("surfaces the configured per-edge message", () => {
    const msgs = runRule(
      "element-types",
      "packages/api-client/src/index.ts",
      importNode("@acme/api", "value"),
    );
    expect(msgs[0]).toContain("import type");
  });

  it("suggests `import type` by default when no custom message is set on a type-only edge", () => {
    const cfg = baseConfig();
    cfg.rules = [{ from: "api-client", allow: ["api"], importKind: "type" }];
    const msgs = runRule(
      "element-types",
      "packages/api-client/src/index.ts",
      importNode("@acme/api", "value"),
      cfg,
    );
    expect(msgs.length).toBe(1);
    expect(msgs[0]).toContain("import type");
  });
});

describe("element-types: re-exports, dynamic import, require, TS import forms", () => {
  it("checks ExportNamedDeclaration re-exports (value, type, inline type)", () => {
    expect(
      runRule("element-types", "packages/web/src/index.ts", exportNamedNode("@acme/db")).length,
    ).toBe(1);
    expect(
      runRule("element-types", "packages/web/src/index.ts", exportNamedNode("@acme/schemas")),
    ).toEqual([]);
    expect(runRule("element-types", "packages/web/src/index.ts", exportNamedNode(null))).toEqual(
      [],
    );
    expect(
      runRule(
        "element-types",
        "packages/api-client/src/index.ts",
        exportNamedNode("@acme/api", "type"),
      ),
    ).toEqual([]);
    expect(
      runRule(
        "element-types",
        "packages/api-client/src/index.ts",
        exportNamedNode("@acme/api", "value", [{ type: "ExportSpecifier", exportKind: "type" }]),
      ),
    ).toEqual([]);
  });

  it("checks ExportAllDeclaration (`export * from` and `export type * from`)", () => {
    expect(
      runRule("element-types", "packages/web/src/index.ts", exportAllNode("@acme/db")).length,
    ).toBe(1);
    expect(
      runRule(
        "element-types",
        "packages/api-client/src/index.ts",
        exportAllNode("@acme/api", "type"),
      ),
    ).toEqual([]);
  });

  it("checks dynamic ImportExpression (literal and static template literal)", () => {
    expect(
      runRule("element-types", "packages/web/src/index.ts", dynamicImportNode("@acme/db")).length,
    ).toBe(1);
    expect(
      runRule("element-types", "packages/web/src/index.ts", dynamicImportNode("@acme/db", true))
        .length,
    ).toBe(1);
    expect(
      runRule("element-types", "packages/web/src/index.ts", dynamicImportNode("@acme/schemas")),
    ).toEqual([]);
  });

  it("checks CommonJS require() and TS import = require()", () => {
    expect(
      runRule("element-types", "packages/web/src/index.ts", requireCallNode("@acme/db")).length,
    ).toBe(1);
    expect(
      runRule("element-types", "packages/web/src/index.ts", tsImportEqualsNode("@acme/db")).length,
    ).toBe(1);
    expect(
      runRule(
        "element-types",
        "packages/api-client/src/index.ts",
        tsImportEqualsNode("@acme/api", "type"),
      ),
    ).toEqual([]);
  });

  it("checks TSImportType (`import('...').Type`) as a type-only import", () => {
    expect(
      runRule("element-types", "packages/api-client/src/index.ts", tsImportTypeNode("@acme/api")),
    ).toEqual([]);
    expect(
      runRule("element-types", "packages/web/src/index.ts", tsImportTypeNode("@acme/db")).length,
    ).toBe(1);
  });
});

describe("element-types: default:'allow' + explicit disallow & override-safe caching", () => {
  it("default:allow widens uncovered edges while enforcing explicit disallow rules on the same root", () => {
    // Reuses the SAME `root` as baseConfig() — verifies WeakMap cache handles
    // distinct `settings.boundaries` objects under one workspace root (overrides).
    const cfg = baseConfig();
    cfg.default = "allow";
    cfg.rules = [
      { from: "web", disallow: ["db"], message: "web cannot touch db" },
      { from: "api-client", disallow: ["api"], importKind: "value" },
    ];

    expect(
      runRule("element-types", "packages/web/src/index.ts", importNode("@acme/core"), cfg),
    ).toEqual([]);

    const dbMsgs = runRule(
      "element-types",
      "packages/web/src/index.ts",
      importNode("@acme/db"),
      cfg,
    );
    expect(dbMsgs).toEqual(["web cannot touch db"]);

    expect(
      runRule(
        "element-types",
        "packages/api-client/src/index.ts",
        importNode("@acme/api", "value"),
        cfg,
      ).length,
    ).toBe(1);
    expect(
      runRule(
        "element-types",
        "packages/api-client/src/index.ts",
        importNode("@acme/api", "type"),
        cfg,
      ),
    ).toEqual([]);
  });
});

describe("element-types: ignore & before() fast-skip", () => {
  it("skips a file matching an ignore pattern (web test file -> db not reported)", () => {
    expect(
      runRule("element-types", "packages/web/src/index.test.ts", importNode("@acme/db")),
    ).toEqual([]);
  });
});

describe("no-unknown", () => {
  it("flags a workspace specifier that resolves to no package (imports, re-exports, dynamic import)", () => {
    const msgs = runRule("no-unknown", "packages/web/src/index.ts", importNode("@acme/nope"));
    expect(msgs.length).toBe(1);
    expect(msgs[0]).toContain("@acme/nope");

    expect(
      runRule("no-unknown", "packages/web/src/index.ts", exportNamedNode("@acme/nope")).length,
    ).toBe(1);
    expect(
      runRule("no-unknown", "packages/web/src/index.ts", dynamicImportNode("@acme/nope")).length,
    ).toBe(1);
  });

  it("supports multiple workspace scopes", () => {
    const cfg = { ...baseConfig(), workspaceScope: ["@acme/", "@shared/"] };
    const msgs = runRule(
      "no-unknown",
      "packages/web/src/index.ts",
      importNode("@shared/missing"),
      cfg,
    );
    expect(msgs.length).toBe(1);
    expect(msgs[0]).toContain("@shared/missing");
  });

  it("does not flag a real workspace package", () => {
    expect(runRule("no-unknown", "packages/web/src/index.ts", importNode("@acme/core"))).toEqual(
      [],
    );
  });

  it("ignores non-workspace specifiers (zod)", () => {
    expect(runRule("no-unknown", "packages/web/src/index.ts", importNode("zod"))).toEqual([]);
  });
});

describe("missing settings", () => {
  it("element-types is a no-op when settings.boundaries is absent", () => {
    expect(
      runRule("element-types", "packages/web/src/index.ts", importNode("@acme/db"), null),
    ).toEqual([]);
  });
});
