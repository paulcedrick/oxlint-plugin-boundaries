import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  classifyPath,
  classifySpecifier,
  classifyTarget,
  evaluate,
  toRelative,
} from "../src/engine.ts";
import type { BoundaryTable, Element, Verdict } from "../src/engine.ts";
import {
  discoverPackages,
  findWorkspaceRoot,
  getPackageIndex,
  resolveSpecifierDir,
  resolveSpecifierPath,
  sep,
} from "../src/discover.ts";

function prefixElement(type: string, prefix: string): Element {
  const re = new RegExp(`^${prefix}(/|$)`);
  return { type, test: (relPath: string) => re.test(relPath) };
}

const ELEMENTS: Element[] = [
  prefixElement("api-http", "apps/api/src/http"),
  prefixElement("api", "apps/api"),
  prefixElement("api-client", "apps/api-client"),
  prefixElement("core", "packages/core"),
];

const TABLE: BoundaryTable = {
  ELEMENTS,
  ALLOW: {
    api: new Set(["core"]),
    "api-http": new Set(["api", "core"]),
  },
  TYPE_ONLY_ALLOW: {
    "api-client": new Set(["core"]),
  },
};

describe("engine: toRelative", () => {
  it("normalizes an absolute path against a root to a forward-slashed relative", () => {
    expect(toRelative("/repo/apps/api/src/http/app.ts", "/repo")).toBe("apps/api/src/http/app.ts");
  });

  it("strips a trailing slash on the root", () => {
    expect(toRelative("/repo/apps/api", "/repo/")).toBe("apps/api");
  });

  it("returns '' when the path equals the root", () => {
    expect(toRelative("/repo", "/repo")).toBe("");
  });

  it("returns the path as-is when it is outside the root", () => {
    expect(toRelative("/other/place", "/repo")).toBe("/other/place");
  });

  it("normalizes backslashes to forward slashes", () => {
    expect(toRelative("\\repo\\apps\\api", "\\repo")).toBe("apps/api");
  });
});

describe("engine: classifyPath", () => {
  it("returns the first-matching element type for a nested path", () => {
    expect(classifyPath("/repo/apps/api/src/http/app.ts", "/repo", ELEMENTS)).toBe("api-http");
  });

  it("falls through to the parent element when the specific one doesn't match", () => {
    expect(classifyPath("/repo/apps/api/src/db/client.ts", "/repo", ELEMENTS)).toBe("api");
  });

  it("returns null when nothing matches", () => {
    expect(classifyPath("/repo/apps/unknown/x.ts", "/repo", ELEMENTS)).toBeNull();
  });

  it("returns null when the path equals the root (empty relative)", () => {
    expect(classifyPath("/repo", "/repo", ELEMENTS)).toBeNull();
  });

  it("classifies a path equal to a package dir with NO trailing slash", () => {
    expect(classifyPath("/repo/apps/api", "/repo", ELEMENTS)).toBe("api");
  });

  it("does NOT let a sibling (apps/api-client) match an apps/api element", () => {
    expect(classifyPath("/repo/apps/api-client/src/x.ts", "/repo", ELEMENTS)).toBe("api-client");
  });
});

describe("engine: evaluate", () => {
  it("allows a self-import (same type)", () => {
    const v: Verdict = evaluate("api", "api", false, TABLE);
    expect(v).toEqual({ allowed: true, reason: "self" });
  });

  it("allows a value edge present in ALLOW", () => {
    expect(evaluate("api", "core", false, TABLE)).toEqual({
      allowed: true,
      reason: "value-allow",
    });
  });

  it("allows a type-only edge only when typeOnly is true and present in TYPE_ONLY_ALLOW", () => {
    expect(evaluate("api-client", "core", true, TABLE)).toEqual({
      allowed: true,
      reason: "type-allow",
    });
  });

  it("disallows that same type-only edge when typeOnly is false", () => {
    expect(evaluate("api-client", "core", false, TABLE)).toEqual({
      allowed: false,
      reason: "disallow",
    });
  });

  it("disallows an edge absent from every table under default:'disallow'", () => {
    expect(evaluate("core", "api", false, TABLE)).toEqual({
      allowed: false,
      reason: "disallow",
    });
  });

  it("allows an uncovered edge under default:'allow', unless explicitly disallowed", () => {
    const disallowTable: BoundaryTable = {
      ...TABLE,
      DISALLOW: { core: new Set(["api"]) },
      VALUE_DISALLOW: { "api-client": new Set(["api"]) },
      TYPE_DISALLOW: { "api-http": new Set(["api-client"]) },
    };
    expect(evaluate("core", "api-client", false, disallowTable, "allow")).toEqual({
      allowed: true,
      reason: "default-allow",
    });
    expect(evaluate("core", "api", false, disallowTable, "allow").allowed).toBe(false);
    expect(evaluate("core", "api", true, disallowTable, "allow").allowed).toBe(false);
    expect(evaluate("api-client", "api", false, disallowTable, "allow").allowed).toBe(false);
    expect(evaluate("api-client", "api", true, disallowTable, "allow").allowed).toBe(true);
    expect(evaluate("api-http", "api-client", true, disallowTable, "allow").allowed).toBe(false);
    expect(evaluate("api-http", "api-client", false, disallowTable, "allow").allowed).toBe(true);
  });

  it("prefers a value-allow over the type-only carve-out even on a type import", () => {
    expect(evaluate("api", "core", true, TABLE)).toEqual({
      allowed: true,
      reason: "value-allow",
    });
  });
});

// --- discover.ts filesystem tests ---

const tempRoots: string[] = [];
let fixtureRoot: string;

function mkTempRoot(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

beforeAll(() => {
  fixtureRoot = mkTempRoot("oxbnd-");

  writeFileSync(
    join(fixtureRoot, "package.json"),
    JSON.stringify({
      name: "root",
      private: true,
      workspaces: ["apps/*", "packages/core"],
    }),
  );

  const mkPkg = (relDir: string, pkgJson: Record<string, unknown>) => {
    const dir = join(fixtureRoot, relDir);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "package.json"), JSON.stringify(pkgJson));
    return dir;
  };

  mkPkg("apps/api", { name: "@scope/api" });
  mkPkg("apps/api-client", { name: "@scope/api-client" });
  mkPkg("packages/core", { name: "@scope/core" });

  mkdirSync(join(fixtureRoot, "apps/api/src/http"), { recursive: true });
});

afterAll(() => {
  for (const r of tempRoots) rmSync(r, { recursive: true, force: true });
});

describe("discover: findWorkspaceRoot", () => {
  it("walks up from a nested dir to the nearest package.json with workspaces", () => {
    const start = join(fixtureRoot, "apps/api/src/http");
    expect(findWorkspaceRoot(start, "/nonexistent-fallback")).toBe(fixtureRoot);
  });

  it("walks up from a nested dir to a pnpm-workspace.yaml root", () => {
    const pnpmRoot = mkTempRoot("oxbnd-pnpm-root-");
    writeFileSync(join(pnpmRoot, "pnpm-workspace.yaml"), "packages:\n  - 'libs/**'\n");
    const nested = join(pnpmRoot, "libs/platform/data-access/audit/src");
    mkdirSync(nested, { recursive: true });
    expect(findWorkspaceRoot(nested, "/fallback")).toBe(pnpmRoot);
  });

  it("returns the fallback when no workspaces ancestor exists", () => {
    const orphan = mkTempRoot("oxorphan-");
    expect(findWorkspaceRoot(orphan, "/the-fallback")).toBe("/the-fallback");
  });
});

describe("discover: discoverPackages / getPackageIndex", () => {
  it("discovers every workspace package across array + literal globs", () => {
    const names = discoverPackages(fixtureRoot)
      .map((p) => p.name)
      .sort();
    expect(names).toEqual(["@scope/api", "@scope/api-client", "@scope/core"]);
  });

  it("builds a name -> dir index", () => {
    const index = getPackageIndex(fixtureRoot);
    expect(index.get("@scope/core")).toBe(join(fixtureRoot, "packages/core"));
    expect(index.get("@scope/api")).toBe(join(fixtureRoot, "apps/api"));
  });

  it("discovers packages from pnpm-workspace.yaml including ** globs, comments, and !negations", () => {
    const pnpmRoot = mkTempRoot("oxbnd-pnpm-");
    writeFileSync(
      join(pnpmRoot, "pnpm-workspace.yaml"),
      [
        "# pnpm workspace config",
        "packages:",
        '  - "apps/*" # apps',
        "  - 'libs/**'",
        "  - '!**/fixtures/**'",
        "  - '!libs/ignored'",
      ].join("\n"),
    );

    const mk = (rel: string, name: string) => {
      const dir = join(pnpmRoot, rel);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "package.json"), JSON.stringify({ name }));
    };

    mk("apps/web", "@prism/web");
    mk("libs/platform/data-access/audit-log", "@prism/audit-log");
    mk("libs/platform/database/prism-db", "@prism/prism-db");
    mk("libs/platform/fixtures/fake", "@prism/fake");
    mk("libs/ignored", "@prism/ignored");
    mk("libs/platform/node_modules/nested-dep", "@prism/should-skip");

    const names = discoverPackages(pnpmRoot)
      .map((p) => p.name)
      .sort();
    expect(names).toEqual(["@prism/audit-log", "@prism/prism-db", "@prism/web"]);
  });

  it("supports pnpm-workspace.yaml flow sequences (`packages: [...]`)", () => {
    const pnpmRoot = mkTempRoot("oxbnd-pnpm-flow-");
    writeFileSync(
      join(pnpmRoot, "pnpm-workspace.yaml"),
      `packages: ["packages/*", "!packages/skip"]\n`,
    );
    for (const [rel, name] of [
      ["packages/a", "@flow/a"],
      ["packages/skip", "@flow/skip"],
    ] as const) {
      const dir = join(pnpmRoot, rel);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "package.json"), JSON.stringify({ name }));
    }
    expect(discoverPackages(pnpmRoot).map((p) => p.name)).toEqual(["@flow/a"]);
  });
});

describe("discover: resolveSpecifierDir & resolveSpecifierPath", () => {
  it("resolves a bare exact package name to its dir", () => {
    const index = getPackageIndex(fixtureRoot);
    expect(resolveSpecifierDir("@scope/core", index)).toBe(join(fixtureRoot, "packages/core"));
  });

  it("resolves a subpath specifier to the longest-prefix package dir", () => {
    const index = getPackageIndex(fixtureRoot);
    expect(resolveSpecifierDir("@scope/core/utils/log", index)).toBe(
      join(fixtureRoot, "packages/core"),
    );
  });

  it("does NOT match @scope/api for @scope/api-client (boundary on name + '/')", () => {
    const index = getPackageIndex(fixtureRoot);
    expect(resolveSpecifierDir("@scope/api-client", index)).toBe(
      join(fixtureRoot, "apps/api-client"),
    );
  });

  it("returns null for an unknown specifier", () => {
    const index = getPackageIndex(fixtureRoot);
    expect(resolveSpecifierDir("totally-unknown-pkg", index)).toBeNull();
  });

  it("resolves package.json exports, subpath wildcards, source, and nx.sourceRoot", () => {
    const root = mkTempRoot("oxbnd-exports-");
    writeFileSync(
      join(root, "package.json"),
      JSON.stringify({ name: "root", private: true, workspaces: ["libs/*"] }),
    );

    const mk = (rel: string, pkg: Record<string, unknown>) => {
      const dir = join(root, rel);
      mkdirSync(join(dir, "src/sub"), { recursive: true });
      writeFileSync(join(dir, "package.json"), JSON.stringify(pkg));
      writeFileSync(join(dir, "src/index.ts"), "export const x = 1;\n");
      writeFileSync(join(dir, "src/sub/util.ts"), "export const u = 1;\n");
      return dir;
    };

    const withExports = mk("libs/a", {
      name: "@acme/a",
      exports: {
        ".": { import: "./dist/index.js", source: "./src/index.ts" },
        "./*": "./src/*.ts",
      },
    });
    const withSource = mk("libs/b", {
      name: "@acme/b",
      source: "./src/index.ts",
      exports: { ".": "./dist/index.js" },
    });
    const withNx = mk("libs/c", {
      name: "@acme/c",
      nx: { sourceRoot: "libs/c/src" },
    });
    const unscoped = mk("libs/plain", {
      name: "plain-utils",
      exports: "./src/index.ts",
    });

    expect(resolveSpecifierPath("@acme/a", root)).toBe(join(withExports, "src/index.ts"));
    expect(resolveSpecifierPath("@acme/a/sub/util", root)).toBe(
      join(withExports, "src/sub/util.ts"),
    );
    expect(resolveSpecifierPath("@acme/b", root)).toBe(join(withSource, "src/index.ts"));
    expect(resolveSpecifierPath("@acme/c", root)).toBe(join(withNx, "src"));
    expect(resolveSpecifierPath("plain-utils", root)).toBe(join(unscoped, "src/index.ts"));
  });
});

describe("engine: classifySpecifier / classifyTarget (integrated with discover)", () => {
  const fixtureElements: Element[] = [
    prefixElement("api", "apps/api"),
    prefixElement("api-client", "apps/api-client"),
    prefixElement("core", "packages/core"),
  ];

  it("classifies a bare workspace specifier to its element type", () => {
    expect(classifySpecifier("@scope/core", fixtureRoot, fixtureElements)).toBe("core");
  });

  it("classifyTarget resolves a relative specifier against the importing file", () => {
    const fromFile = join(fixtureRoot, "apps/api/src/http/app.ts");
    const type = classifyTarget("../../../api-client/src/x.ts", fromFile, fixtureRoot, {
      elements: fixtureElements,
      workspaceScope: "@scope/",
    });
    expect(type).toBe("api-client");
  });

  it("classifyTarget resolves configured path aliases", () => {
    const fromFile = join(fixtureRoot, "apps/api/src/http/app.ts");
    const type = classifyTarget("@core/utils", fromFile, fixtureRoot, {
      elements: fixtureElements,
      aliases: [{ prefix: "@core/", target: "packages/core/" }],
    });
    expect(type).toBe("core");
  });

  it("classifyTarget resolves a bare workspace specifier within scope", () => {
    const fromFile = join(fixtureRoot, "apps/api/src/http/app.ts");
    expect(
      classifyTarget("@scope/core", fromFile, fixtureRoot, {
        elements: fixtureElements,
        workspaceScope: "@scope/",
      }),
    ).toBe("core");
  });

  it("classifyTarget returns null for an external (out-of-scope) dependency", () => {
    const fromFile = join(fixtureRoot, "apps/api/src/http/app.ts");
    expect(
      classifyTarget("zod", fromFile, fixtureRoot, {
        elements: fixtureElements,
        workspaceScope: "@scope/",
      }),
    ).toBeNull();
  });
});

describe("discover: sep re-export", () => {
  it("re-exports the platform path separator", () => {
    expect(typeof sep).toBe("string");
    expect(sep.length).toBe(1);
  });
});
