// End-to-end suite — drives the REAL oxlint CLI over synthetic workspaces
// (npm/Bun workspaces, pnpm-workspace.yaml monorepo, and a single-package repo
// using oxlint.config.ts).

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync, execSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const repoRoot = resolve(import.meta.dir, "..");
const oxlintBin = process.env.OXLINT_BIN || resolve(repoRoot, "node_modules/.bin/oxlint");
const builtPlugin = resolve(repoRoot, "dist/index.js");

const tempDirs: string[] = [];
let workspace: string;
let configPath: string;

const boundariesSettings = {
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
      message: "api-client may import api ONLY as `import type`.",
    },
  ],
  default: "disallow",
  ignore: ["**/*.test.ts", "**/*.spec.ts"],
  workspaceScope: "@acme/",
};

function mkTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writePkg(rootDir: string, dir: string, pkgJson: Record<string, unknown>): void {
  mkdirSync(join(rootDir, dir, "src"), { recursive: true });
  writeFileSync(join(rootDir, dir, "package.json"), JSON.stringify(pkgJson));
}

function writeFixture(rootDir: string, relPath: string, code: string): string {
  const abs = join(rootDir, relPath);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, `${code}\nexport const _ = 1;\n`);
  return abs;
}

function fixture(relPath: string, code: string): string {
  return writeFixture(workspace, relPath, code);
}

beforeAll(() => {
  if (!existsSync(builtPlugin)) {
    execSync("bun run build", { cwd: repoRoot, stdio: "ignore" });
  }

  workspace = mkTempDir("oxb-e2e-");
  writeFileSync(
    join(workspace, "package.json"),
    JSON.stringify({
      name: "synthetic-root",
      private: true,
      workspaces: ["packages/*"],
    }),
  );
  for (const [dir, name] of [
    ["packages/core", "@acme/core"],
    ["packages/db", "@acme/db"],
    ["packages/schemas", "@acme/schemas"],
    ["packages/web", "@acme/web"],
    ["packages/api", "@acme/api"],
    ["packages/api-client", "@acme/api-client"],
  ] as const) {
    writePkg(workspace, dir, { name, version: "0.0.0" });
  }

  configPath = join(workspace, ".oxlintrc.json");
  writeFileSync(
    configPath,
    JSON.stringify(
      {
        plugins: [],
        jsPlugins: [builtPlugin],
        settings: { boundaries: boundariesSettings },
        rules: {
          "boundaries/element-types": "error",
          "boundaries/no-unknown": "error",
        },
        ignorePatterns: ["**/node_modules/**"],
      },
      null,
      2,
    ),
  );
});

afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

type LintRun = { status: number | null; output: string };

function runOxlint(cfg: string, target: string, cwd: string): LintRun {
  const result = spawnSync(oxlintBin, ["-c", cfg, target], {
    cwd,
    encoding: "utf8",
  });
  return {
    status: result.status,
    output: (result.stdout ?? "") + (result.stderr ?? ""),
  };
}

function lint(fixturePath: string, opts: { cwd?: string } = {}): LintRun {
  return runOxlint(configPath, fixturePath, opts.cwd ?? workspace);
}

const ELEMENT_TYPES_RULE = "boundaries(element-types)";
const NO_UNKNOWN_RULE = "boundaries(no-unknown)";

function expectRejected(run: LintRun, fromType: string, toType: string): void {
  expect(run.status).not.toBe(0);
  expect(run.output).toContain(ELEMENT_TYPES_RULE);
  expect(run.output).toContain(`'${fromType}'`);
  expect(run.output).toContain(`'${toType}'`);
}

function expectClean(run: LintRun): void {
  expect(run.output).not.toContain(ELEMENT_TYPES_RULE);
  expect(run.output).not.toContain(NO_UNKNOWN_RULE);
  expect(run.status).toBe(0);
}

describe("e2e: element-types value edges (bare workspace specifiers)", () => {
  test("web -> schemas is allowed", () => {
    expectClean(lint(fixture("packages/web/src/ok-schemas.ts", `import "@acme/schemas";`)));
  });

  test("web -> api-client is allowed", () => {
    expectClean(lint(fixture("packages/web/src/ok-client.ts", `import "@acme/api-client";`)));
  });

  test("web -> db is rejected (not in allow-list)", () => {
    expectRejected(lint(fixture("packages/web/src/bad-db.ts", `import "@acme/db";`)), "web", "db");
  });

  test("core -> db is allowed; core -> web is rejected", () => {
    expectClean(lint(fixture("packages/core/src/ok-db.ts", `import "@acme/db";`)));
    expectRejected(
      lint(fixture("packages/core/src/bad-web.ts", `import "@acme/web";`)),
      "core",
      "web",
    );
  });

  test("db -> core is rejected (db may only reach schemas)", () => {
    expectRejected(
      lint(fixture("packages/db/src/bad-core.ts", `import "@acme/core";`)),
      "db",
      "core",
    );
  });
});

describe("e2e: self-imports and external deps", () => {
  test("relative self-import within core is allowed", () => {
    fixture("packages/core/src/helper.ts", `export const h = 1;`);
    expectClean(lint(fixture("packages/core/src/ok-self.ts", `import "./helper.ts";`)));
  });

  test("external dependency (zod) is ignored", () => {
    expectClean(lint(fixture("packages/web/src/ok-external.ts", `import "zod";`)));
  });
});

describe("e2e: type-only carve-out & inline type specifiers (api-client -> api)", () => {
  test("VALUE import of @acme/api from api-client is rejected with custom message", () => {
    const run = lint(
      fixture("packages/api-client/src/bad-value.ts", `import { x } from "@acme/api";`),
    );
    expect(run.status).not.toBe(0);
    expect(run.output).toContain(ELEMENT_TYPES_RULE);
    expect(run.output).toContain("api-client may import api ONLY as `import type`.");
  });

  test("`import type` of @acme/api from api-client is allowed", () => {
    expectClean(
      lint(fixture("packages/api-client/src/ok-type.ts", `import type { X } from "@acme/api";`)),
    );
  });

  test("inline `import { type X }` is allowed; mixed `import { type X, y }` is rejected", () => {
    expectClean(
      lint(
        fixture("packages/api-client/src/ok-inline-type.ts", `import { type X } from "@acme/api";`),
      ),
    );
    const bad = lint(
      fixture(
        "packages/api-client/src/bad-mixed-type.ts",
        `import { type X, y } from "@acme/api";\nvoid y;`,
      ),
    );
    expect(bad.status).not.toBe(0);
    expect(bad.output).toContain(ELEMENT_TYPES_RULE);
  });
});

describe("e2e: re-exports, dynamic import(), require(), and TS import() types", () => {
  test("re-exports (`export { x } from` and `export * from`) are enforced", () => {
    expectRejected(
      lint(fixture("packages/web/src/bad-reexport-named.ts", `export { x } from "@acme/db";`)),
      "web",
      "db",
    );
    expectRejected(
      lint(fixture("packages/web/src/bad-reexport-all.ts", `export * from "@acme/db";`)),
      "web",
      "db",
    );
    expectClean(
      lint(
        fixture(
          "packages/api-client/src/ok-reexport-type.ts",
          `export type { X } from "@acme/api";`,
        ),
      ),
    );
  });

  test("dynamic import() and require() are enforced", () => {
    expectRejected(
      lint(
        fixture("packages/web/src/bad-dynamic.ts", `export const load = () => import("@acme/db");`),
      ),
      "web",
      "db",
    );
    expectRejected(
      lint(fixture("packages/web/src/bad-require.ts", `export const db = require("@acme/db");`)),
      "web",
      "db",
    );
  });

  test("TS import() type queries honor type-only rules", () => {
    expectClean(
      lint(
        fixture(
          "packages/api-client/src/ok-ts-import-type.ts",
          `export type ApiType = import("@acme/api").AppType;`,
        ),
      ),
    );
    expectRejected(
      lint(
        fixture(
          "packages/web/src/bad-ts-import-type.ts",
          `export type DbType = import("@acme/db").Db;`,
        ),
      ),
      "web",
      "db",
    );
  });
});

describe("e2e: no-unknown", () => {
  test("a typo'd @acme/* specifier is flagged", () => {
    const run = lint(fixture("packages/web/src/bad-unknown.ts", `import "@acme/nope";`));
    expect(run.status).not.toBe(0);
    expect(run.output).toContain(NO_UNKNOWN_RULE);
    expect(run.output).toContain("@acme/nope");
  });

  test("a real workspace package is not flagged by no-unknown", () => {
    const run = lint(fixture("packages/web/src/ok-known.ts", `import "@acme/schemas";`));
    expect(run.output).not.toContain(NO_UNKNOWN_RULE);
  });
});

describe("e2e: cwd-independence", () => {
  test("classification is the same when oxlint runs from a workspace subdir", () => {
    const f = fixture("packages/db/src/bad-core-subdir.ts", `import "@acme/core";`);
    expectRejected(lint(f, { cwd: join(workspace, "packages", "db") }), "db", "core");
  });
});

describe("e2e: pnpm-workspace.yaml + exports entry resolution + glob element patterns", () => {
  test("discovers pnpm packages and classifies exported source entries against glob elements", () => {
    const pnpmWs = mkTempDir("oxb-e2e-pnpm-");
    writeFileSync(
      join(pnpmWs, "pnpm-workspace.yaml"),
      `packages:\n  - "libs/**"\n  - "!**/fixtures/**"\n`,
    );
    writeFileSync(join(pnpmWs, "package.json"), JSON.stringify({ name: "prism", private: true }));
    writePkg(pnpmWs, "libs/platform/data-access/audit-log", {
      name: "@prism/audit-log",
      exports: { ".": "./src/index.ts" },
    });
    writePkg(pnpmWs, "libs/platform/database/prism-db", {
      name: "@prism/prism-db",
      exports: { ".": "./src/index.ts" },
    });
    writePkg(pnpmWs, "libs/platform/ui/dashboard", {
      name: "@prism/dashboard",
      exports: { ".": "./src/index.ts" },
    });

    const pnpmCfg = join(pnpmWs, ".oxlintrc.json");
    writeFileSync(
      pnpmCfg,
      JSON.stringify({
        plugins: [],
        jsPlugins: [builtPlugin],
        settings: {
          boundaries: {
            elements: [
              { type: "data-access", pattern: "libs/*/data-access/*/src/**" },
              { type: "database", pattern: "libs/*/database/*/src/**" },
              { type: "ui", pattern: "libs/*/ui/*/src/**" },
            ],
            rules: [
              { from: "data-access", allow: ["database"] },
              { from: "ui", allow: ["data-access"] },
            ],
            default: "disallow",
          },
        },
        rules: {
          "boundaries/element-types": "error",
          "boundaries/no-unknown": "error",
        },
      }),
    );

    const okFile = writeFixture(
      pnpmWs,
      "libs/platform/data-access/audit-log/src/index.ts",
      `import "@prism/prism-db";`,
    );
    expectClean(runOxlint(pnpmCfg, okFile, pnpmWs));

    const badFile = writeFixture(
      pnpmWs,
      "libs/platform/ui/dashboard/src/index.ts",
      `import "@prism/prism-db";`,
    );
    expectRejected(runOxlint(pnpmCfg, badFile, pnpmWs), "ui", "database");
  });
});

describe("e2e: single-package repo with path aliases and default:'allow' + disallow", () => {
  test("works without workspaceScope, resolves @/ aliases, and enforces disallow rules", () => {
    const single = mkTempDir("oxb-e2e-single-");
    writeFileSync(join(single, "package.json"), JSON.stringify({ name: "my-app", private: true }));

    const singleCfg = join(single, ".oxlintrc.json");
    writeFileSync(
      singleCfg,
      JSON.stringify({
        plugins: [],
        jsPlugins: [builtPlugin],
        settings: {
          boundaries: {
            elements: [
              { type: "ui", pattern: "src/ui/**" },
              { type: "db", pattern: "src/db/**" },
              { type: "shared", pattern: "src/shared/**" },
            ],
            rules: [
              {
                from: "ui",
                disallow: ["db"],
                message: "UI components cannot import database modules directly.",
              },
            ],
            default: "allow",
            aliases: { "@/": "src/" },
          },
        },
        rules: {
          "boundaries/element-types": "error",
          "boundaries/no-unknown": "error",
        },
      }),
    );

    const okFile = writeFixture(single, "src/ui/button.ts", `import "@/shared/format";`);
    expectClean(runOxlint(singleCfg, okFile, single));

    const badFile = writeFixture(single, "src/ui/page.ts", `import "@/db/client";`);
    const run = runOxlint(singleCfg, badFile, single);
    expect(run.status).not.toBe(0);
    expect(run.output).toContain(ELEMENT_TYPES_RULE);
    expect(run.output).toContain("UI components cannot import database modules directly.");
  });
});
