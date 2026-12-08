# oxlint-plugin-boundaries

Config-driven **cross-package / element-type boundaries** for [oxlint](https://oxc.rs) — enforce an architectural dependency matrix (which parts of your codebase may import which) **with zero module resolver setup**.

Declare your element table and allow/disallow matrix in `oxlint.config.ts` or `.oxlintrc.json`; the plugin classifies every import and re-export by file path and flags disallowed edges. Works in **Bun, npm, pnpm (`pnpm-workspace.yaml`), and Yarn monorepos** as well as **single-package repositories** (with optional path aliases like `@/`).

> **Status: alpha.** oxlint's JS plugin system (`jsPlugins`) is itself alpha and not yet semver-stable. This plugin declares a tested `oxlint` range in `peerDependencies` and is exercised against an `oxlint` version matrix (`1.69.0` and `latest`) in CI. It is wrapped with `eslintCompatPlugin`, so it also runs under ESLint v9+. See [Versioning & the alpha pin](#versioning--the-alpha-pin).

## Why this exists

oxlint has no native cross-package boundaries rule. While [`eslint-plugin-boundaries`](https://github.com/javierbrea/eslint-plugin-boundaries) now supports running under oxlint's `jsPlugins` layer, it still requires installing and configuring a separate JS module resolver (`eslint-import-resolver-typescript` or `eslint-import-resolver-oxc`) and brings a large configuration surface.

`oxlint-plugin-boundaries` takes a lighter, **resolver-less** approach:

- **Zero resolver setup** — discovers workspace packages from `pnpm-workspace.yaml` or `package.json` `workspaces`, indexes `name → package` once, and resolves bare specifiers (`@scope/pkg[/sub]`) through `package.json` `exports` / `source` / `main` (falling back to the package directory).
- **Native oxlint `createOnce` performance** — uses `createOnce` + `before()` fast-skip so ignored or unclassified files skip AST traversal completely, with automatic ESLint v9 compatibility via `eslintCompatPlugin`.
- **Minimal, readable matrix** — declare elements (including globs and multi-pattern groups), allow/disallow rules, type-only carve-outs, and optional path aliases in a few lines of typed config.

## Install

```sh
bun add -D oxlint-plugin-boundaries
# or: npm i -D oxlint-plugin-boundaries  /  pnpm add -D oxlint-plugin-boundaries
```

`oxlint` is a peer dependency — install it yourself and keep it within the supported range.

## Usage

Reference the plugin in `jsPlugins`, describe your architecture under `settings.boundaries`, and turn the rules on. Both `oxlint.config.ts` (typed!) and `.oxlintrc.json` are supported:

### `oxlint.config.ts` (recommended)

```ts
import { defineConfig } from "oxlint";
import type { BoundariesSettings } from "oxlint-plugin-boundaries";

const boundaries: BoundariesSettings = {
  // Ordered: more-specific patterns BEFORE their parents. First match wins.
  elements: [
    { type: "core", pattern: "packages/core/**" },
    { type: "db", pattern: "packages/db/**" },
    { type: "schemas", pattern: "packages/schemas/**" },
    { type: "api-client", pattern: "packages/api-client/**" },
    { type: "app-api", pattern: "apps/api/**" },
    { type: "app-web", pattern: "apps/web/**" },
  ],
  rules: [
    { from: "core", allow: ["db", "schemas"] },
    { from: "db", allow: ["schemas"] },
    { from: "app-web", allow: ["api-client", "schemas"] },
    {
      from: "api-client",
      allow: ["app-api"],
      importKind: "type",
      message: "api-client may import apps/api only as `import type`.",
    },
  ],
  default: "disallow",
  ignore: ["**/*.test.ts", "**/*.spec.ts"],
};

export default defineConfig({
  jsPlugins: ["oxlint-plugin-boundaries"],
  settings: { boundaries },
  rules: {
    "boundaries/element-types": "error",
    "boundaries/no-unknown": "error",
  },
});
```

### `.oxlintrc.json`

```jsonc
{
  "jsPlugins": ["oxlint-plugin-boundaries"],
  "settings": {
    "boundaries": {
      "elements": [
        { "type": "core", "pattern": "packages/core/**" },
        { "type": "db", "pattern": "packages/db/**" },
        { "type": "schemas", "pattern": "packages/schemas/**" },
        { "type": "api-client", "pattern": "packages/api-client/**" },
        { "type": "app-api", "pattern": "apps/api/**" },
        { "type": "app-web", "pattern": "apps/web/**" },
      ],
      "rules": [
        { "from": "core", "allow": ["db", "schemas"] },
        { "from": "db", "allow": ["schemas"] },
        { "from": "app-web", "allow": ["api-client", "schemas"] },
        {
          "from": "api-client",
          "allow": ["app-api"],
          "importKind": "type",
          "message": "api-client may import apps/api only as `import type`.",
        },
      ],
      "default": "disallow",
      "ignore": ["**/*.test.ts", "**/*.spec.ts"],
    },
  },
  "rules": {
    "boundaries/element-types": "error",
    "boundaries/no-unknown": "error",
  },
}
```

### Single-package app with path aliases & `default: "allow"`

```ts
import { defineConfig } from "oxlint";
import type { BoundariesSettings } from "oxlint-plugin-boundaries";

const boundaries: BoundariesSettings = {
  elements: [
    { type: "ui", pattern: "src/ui/**" },
    { type: "db", pattern: "src/db/**" },
    { type: "shared", pattern: ["src/shared/**", "src/lib/**"] },
  ],
  rules: [
    {
      from: "ui",
      disallow: ["db"],
      message: "UI components must not import database modules directly.",
    },
  ],
  default: "allow",
  aliases: { "@/": "src/" },
};

export default defineConfig({
  jsPlugins: ["oxlint-plugin-boundaries"],
  settings: { boundaries },
  rules: {
    "boundaries/element-types": "error",
  },
});
```

> oxlint resolves `jsPlugins` paths **relative to the config file**. Using the package name (as above) is the normal case; a relative path would be resolved against the config file's location, not your shell's cwd.

## Configuration (`settings.boundaries`)

This object is the plugin's public API (typed as `BoundariesSettings`).

| Field            | Type                      | Required                  | Meaning                                                                                                                                                                                                                                   |
| ---------------- | ------------------------- | ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `elements`       | `ElementConfig[]`         | yes                       | Ordered list mapping path patterns to element types. **First match wins**, so list specific patterns before their parents.                                                                                                                |
| `rules`          | `RuleConfig[]`            | yes                       | Directional allow/disallow matrix. Each entry says what `from` element(s) may or may not import.                                                                                                                                          |
| `default`        | `"disallow"` \| `"allow"` | no (default `"disallow"`) | Verdict for an edge not covered by any rule.                                                                                                                                                                                              |
| `ignore`         | `string[]`                | no                        | Glob patterns for files to skip entirely (matched against root-relative paths).                                                                                                                                                           |
| `workspaceScope` | `string` \| `string[]`    | no (derived)              | Package-name scope prefix(es) used by `boundaries/no-unknown` (e.g. `"@acme/"` or `["@acme/", "@shared/"]`). Derived automatically from discovered workspace packages when omitted; optional and unused in single-package/unscoped repos. |
| `aliases`        | `Record<string, string>`  | no                        | Optional specifier-prefix to root-relative path map (e.g. `{ "@/": "src/" }`) for resolving project path aliases without a module resolver. Longest prefix wins.                                                                          |

**`ElementConfig`**

| Field     | Type                   | Meaning                                                                                                                                          |
| --------- | ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `type`    | `string`               | Unique element type name, referenced by `rules`.                                                                                                 |
| `pattern` | `string` \| `string[]` | Root-relative path prefix or glob(s) classifying files into this type. Supports `*` within a segment, `**` across segments, and arrays of roots. |

**`RuleConfig`**

| Field        | Type                   | Meaning                                                                                                                                                             |
| ------------ | ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `from`       | `string` \| `string[]` | Importing element type(s) this rule governs.                                                                                                                        |
| `allow`      | `string[]`             | Optional (at least one of `allow` or `disallow` required). Element types `from` may import.                                                                         |
| `disallow`   | `string[]`             | Optional. Element types `from` may NOT import (takes precedence over `allow` and `default: "allow"`).                                                               |
| `importKind` | `"value"` \| `"type"`  | Optional. On `allow`, `"type"` narrows permission to type-only edges. On `disallow`, `"value"` forbids value imports while leaving `import type` allowed/uncovered. |
| `message`    | `string`               | Optional. Custom diagnostic message shown when an edge in this rule is violated.                                                                                    |

Self-imports (an element importing its own type) are always allowed. External dependencies (npm packages outside your workspace and aliases) are never boundary edges and are ignored.

### Rules

- **`boundaries/element-types`** — the core rule. Classifies both ends of every module reference and reports edges your matrix disallows (honoring type-only carve-outs and explicit `disallow` rules).
- **`boundaries/no-unknown`** — flags a workspace-scoped specifier that resolves to _no_ declared workspace package (typically a typo or a deleted package).

### Supported module syntax

Both rules inspect:

- Static imports: `import x from "..."`, `import "..."`, `import type { X } from "..."`, and inline type-only specifiers (`import { type A, type B } from "..."`)
- Re-exports: `export { x } from "..."`, `export type { X } from "..."`, `export { type X } from "..."`, `export * from "..."`, `export type * from "..."`
- Dynamic imports: `import("...")` (string literals and expressionless template literals)
- CommonJS & TS import-equals: `require("...")`, `import x = require("...")`
- TypeScript import types: `type T = import("...").T` (evaluated as type-only)

## How classification works

1. **Find the workspace root** — walk up from the file to the nearest directory containing `pnpm-workspace.yaml` or a `package.json` declaring `workspaces` (falls back to oxlint's cwd for single-package repos). Keying off the file path keeps results identical regardless of the directory you invoke oxlint from.
2. **Index packages** — expand workspace globs (including literal dirs, `*`, `**`, and `!negation` patterns) from `pnpm-workspace.yaml` or `package.json`; read each package's metadata once and memoize it per root.
3. **Classify both ends** — the importing file by its root-relative path; the target by resolving relative specifiers against the file's directory, matching configured `aliases`, or resolving bare workspace specifiers (`@scope/pkg[/sub]` or unscoped workspace package names) through `package.json` `source` / `exports` / `nx.sourceRoot` / `module` / `main` (falling back to the package directory).
4. **Evaluate** — `self` → allowed; explicit `disallow` → disallowed; `allow` → allowed; type-only + `TYPE_ONLY_ALLOW` → allowed; otherwise `default` decides.

## Versioning & the alpha pin

oxlint's `jsPlugins` API is **alpha** and not semver-stable. The policy here:

- `peerDependencies.oxlint` declares the tested range (`>=1.69.0 <2`); CI exercises the e2e suite against both the floor (`1.69.0`) and `latest`.
- When oxlint ships a breaking plugin-API change, this package cuts a new release with an updated range. The test suite is the tripwire — there are no defensive version guards in the runtime.
- Keep your `oxlint` within the supported range for predictable behavior.

## Authoring / build (for contributors)

Authored in TypeScript, shipped as compiled **ESM `.js` + `.d.ts`** built with [tsdown](https://tsdown.dev) (Oxc / Rolldown).

```sh
bun install
bun run type-check
bun run fmt:check
bun run build        # tsdown -> dist/ (.js + .d.ts), runs publint + attw
bun run lint         # dogfoods this very plugin via oxlint.config.ts
bun test
```

> This package requires **Node ≥ 22.12.0** (matching oxlint's Node 22+ floor; see `engines` in `package.json`). CI runs on Node 24 LTS.

## Releasing

Releases are **fully automated from commit messages** — there is no manual version bump. Pull requests are verified by the read-only [CI workflow](.github/workflows/ci.yml) (type-check, format check, build + `publint`/`attw`, dogfood lint, unit + e2e tests, and an `oxlint` version matrix). Pushes to `main` run the [Release workflow](.github/workflows/release.yml): a `verify` job followed by a `release` job powered by [semantic-release](https://semantic-release.gitbook.io/semantic-release), which computes the next version from Conventional Commits, updates `package.json` + `CHANGELOG.md`, tags the release, publishes to npm, and opens a GitHub Release.

| Commit                                                        | Release   | Example (from `0.1.0`) |
| ------------------------------------------------------------- | --------- | ---------------------- |
| `fix:` / `perf:` / `revert:`                                  | **patch** | `0.1.1`                |
| `feat:`                                                       | **minor** | `0.2.0`                |
| `feat!:` / any commit with `BREAKING CHANGE:` in body         | **minor** | `0.2.0` _(pre-1.0)_    |
| `docs:` / `chore:` / `refactor:` / `test:` / `ci:` / `style:` | _none_    | —                      |

**Pre-1.0 policy.** While this package is in `0.x`, breaking changes bump the **minor** version (not `1.0.0`) via `releaseRules` in [`.releaserc.json`](.releaserc.json). When the API is ready for 1.0, remove `{ "breaking": true, "release": "minor" }`.

> **Maintainer setup.** Publishing uses the `NPM_CI_TOKEN` repository secret (an npm Automation token). To migrate to [npm Trusted Publishing](https://docs.npmjs.com/trusted-publishers) with provenance later, configure a Trusted Publisher on npmjs.com pointing at `.github/workflows/release.yml` and add `id-token: write` to the `release` job's `permissions`.

**Recovering a failed release.** If npm publish fails after `@semantic-release/git` pushes the version-bump commit, fix the cause and re-run the **Release** workflow via `workflow_dispatch` — semantic-release is idempotent and will complete the publish without double-releasing.

## License

[MIT](./LICENSE) © Paul Cedrick Artigo
