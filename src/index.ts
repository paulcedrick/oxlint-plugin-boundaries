// Public entry point for oxlint-plugin-boundaries.
//
// Wires the generic engine (`engine.ts`), workspace discovery (`discover.ts`),
// and config layer (`config.ts`) into two oxlint JS plugin rules (wrapped with
// `eslintCompatPlugin` so they also work under ESLint v9+):
//   - boundaries/element-types — enforce the configured allow/disallow matrix
//     (including type-only carve-outs and the `default` verdict).
//   - boundaries/no-unknown    — flag a workspace-scoped specifier that resolves
//     to no workspace package (typo / deleted package).
//
// Oxlint's JS plugin layer exposes no built-in module resolver, so both ends of
// an import/export are classified by FILE PATH. Per-file setup runs once in
// `before()`, returning `false` to skip AST traversal on ignored, unconfigured,
// or unclassified files.

import { definePlugin, defineRule, eslintCompatPlugin } from "@oxlint/plugins";
import type { Context, ESTree } from "@oxlint/plugins";
import { dirname } from "node:path";

import { compileConfig } from "./config.js";
import type {
  AliasEntry,
  BoundariesSettings,
  BoundaryTable,
  CompiledBoundaries,
  Element,
  ElementConfig,
  RuleConfig,
  Verdict,
} from "./config.js";
import {
  discoverPackages,
  findWorkspaceRoot,
  getPackageIndex,
  resolveSpecifierDir,
} from "./discover.js";
import { classifyPath, classifyTarget, evaluate, toRelative } from "./engine.js";

export type {
  AliasEntry,
  BoundariesSettings,
  BoundaryTable,
  CompiledBoundaries,
  Element,
  ElementConfig,
  RuleConfig,
  Verdict,
};

type ReportableNode =
  | ESTree.ImportDeclaration
  | ESTree.ExportNamedDeclaration
  | ESTree.ExportAllDeclaration
  | ESTree.ImportExpression
  | ESTree.CallExpression
  | ESTree.TSImportEqualsDeclaration
  | ESTree.TSImportType;

// Resolve the workspace root for a file, memoized by directory. Keying off the
// file path (not cwd) keeps classification cwd-independent.
const rootCache = new Map<string, string>();
function rootFor(filename: string, cwd: string): string {
  const fileDir = dirname(filename);
  const cached = rootCache.get(fileDir);
  if (cached !== undefined) return cached;
  const root = findWorkspaceRoot(fileDir, cwd);
  rootCache.set(fileDir, root);
  return root;
}

// Compile `settings.boundaries` memoized per (settings object reference, root).
// Keying by settings object supports Oxlint nested configs and `overrides` that
// supply distinct `settings.boundaries` under the same workspace root, while
// letting old config objects be garbage-collected in long-lived LSP sessions.
const compiledCache = new WeakMap<object, Map<string, CompiledBoundaries>>();

function compiledFor(context: Context, root: string): CompiledBoundaries | null {
  const settings = context.settings as { boundaries?: unknown } | undefined;
  const raw = settings?.boundaries;
  if (raw === undefined || raw === null) return null;

  if (typeof raw !== "object") {
    // Let compileConfig throw an actionable BoundariesConfigError.
    return compileConfig(raw);
  }

  let byRoot = compiledCache.get(raw);
  const cached = byRoot?.get(root);
  if (cached !== undefined) return cached;

  const packageNames = discoverPackages(root).map((p) => p.name);
  const compiled = compileConfig(raw, { packageNames });
  if (!byRoot) {
    byRoot = new Map();
    compiledCache.set(raw, byRoot);
  }
  byRoot.set(root, compiled);
  return compiled;
}

function isIgnored(compiled: CompiledBoundaries, filename: string, root: string): boolean {
  if (compiled.ignore.length === 0) return false;
  const rel = toRelative(filename, root);
  return compiled.ignore.some((matcher) => matcher.test(rel));
}

// Extract a static string value from an expression (string literal or
// expressionless template literal) for `import(...)` and `require(...)`.
function extractStaticString(node: ESTree.Expression | ESTree.Argument): string | null {
  if (node.type === "Literal" && typeof node.value === "string") {
    return node.value;
  }
  if (
    node.type === "TemplateLiteral" &&
    node.expressions.length === 0 &&
    node.quasis.length === 1
  ) {
    return node.quasis[0]?.value.cooked ?? null;
  }
  return null;
}

function isTypeOnlyImport(node: ESTree.ImportDeclaration): boolean {
  if (node.importKind === "type") return true;
  // `import { type Foo, type Bar } from "..."` has `node.importKind === "value"`,
  // yet every specifier is type-only. Side-effect imports (`specifiers.length === 0`)
  // are runtime value imports.
  if (Array.isArray(node.specifiers) && node.specifiers.length > 0) {
    return node.specifiers.every(
      (spec) => spec.type === "ImportSpecifier" && spec.importKind === "type",
    );
  }
  return false;
}

function isTypeOnlyExportNamed(node: ESTree.ExportNamedDeclaration): boolean {
  if (node.exportKind === "type") return true;
  if (Array.isArray(node.specifiers) && node.specifiers.length > 0) {
    return node.specifiers.every((spec) => spec.exportKind === "type");
  }
  return false;
}

type CheckEdge = (specifier: string, typeOnly: boolean, node: ReportableNode) => void;

function buildModuleVisitors(check: CheckEdge) {
  return {
    ImportDeclaration(node: ESTree.ImportDeclaration) {
      check(node.source.value, isTypeOnlyImport(node), node);
    },
    ExportNamedDeclaration(node: ESTree.ExportNamedDeclaration) {
      if (!node.source) return;
      check(node.source.value, isTypeOnlyExportNamed(node), node);
    },
    ExportAllDeclaration(node: ESTree.ExportAllDeclaration) {
      check(node.source.value, node.exportKind === "type", node);
    },
    ImportExpression(node: ESTree.ImportExpression) {
      const specifier = extractStaticString(node.source);
      if (specifier !== null) check(specifier, false, node);
    },
    CallExpression(node: ESTree.CallExpression) {
      if (
        node.callee.type !== "Identifier" ||
        node.callee.name !== "require" ||
        node.arguments.length === 0
      ) {
        return;
      }
      const firstArg = node.arguments[0];
      if (!firstArg) return;
      const specifier = extractStaticString(firstArg);
      if (specifier !== null) check(specifier, false, node);
    },
    TSImportEqualsDeclaration(node: ESTree.TSImportEqualsDeclaration) {
      if (node.moduleReference.type !== "TSExternalModuleReference") return;
      check(node.moduleReference.expression.value, node.importKind === "type", node);
    },
    TSImportType(node: ESTree.TSImportType) {
      if (node.source && typeof node.source.value === "string") {
        check(node.source.value, true, node);
      }
    },
  };
}

const plugin = eslintCompatPlugin(
  definePlugin({
    meta: { name: "boundaries" },
    rules: {
      "element-types": defineRule({
        meta: {
          type: "problem",
          docs: {
            description: "Enforce the configured cross-package / element-type dependency matrix.",
          },
          messages: {
            custom: "{{message}}",
            disallowed: "'{{from}}' is not allowed to import '{{to}}'.",
            disallowedValue:
              "'{{from}}' is not allowed to import '{{to}}' as a value. Use `import type` instead.",
          },
        },
        createOnce(context: Context) {
          let filename = "";
          let root = "";
          let compiled: CompiledBoundaries | null = null;
          let fromType: string | null = null;

          const checkEdge: CheckEdge = (specifier, typeOnly, node) => {
            if (!compiled || fromType === null) return;

            const toType = classifyTarget(specifier, filename, root, {
              elements: compiled.elements,
              workspaceScope: compiled.workspaceScope,
              workspaceScopes: compiled.workspaceScopes,
              aliases: compiled.aliases,
            });
            if (toType === null) return; // external dep / unclassifiable

            const verdict = evaluate(fromType, toType, typeOnly, compiled.table, compiled.default);
            if (verdict.allowed) return;

            const custom = compiled.messageFor(fromType, toType);
            if (custom !== undefined) {
              context.report({ messageId: "custom", data: { message: custom }, node });
              return;
            }

            if (
              !typeOnly &&
              evaluate(fromType, toType, true, compiled.table, compiled.default).allowed
            ) {
              context.report({
                messageId: "disallowedValue",
                data: { from: fromType, to: toType },
                node,
              });
              return;
            }

            context.report({
              messageId: "disallowed",
              data: { from: fromType, to: toType },
              node,
            });
          };

          return {
            before() {
              filename = context.filename;
              root = rootFor(filename, context.cwd);
              compiled = compiledFor(context, root);
              if (!compiled || isIgnored(compiled, filename, root)) {
                compiled = null;
                fromType = null;
                return false;
              }
              fromType = classifyPath(filename, root, compiled.elements);
              if (fromType === null) return false;
              return undefined;
            },
            ...buildModuleVisitors(checkEdge),
          };
        },
      }),

      "no-unknown": defineRule({
        meta: {
          type: "problem",
          docs: {
            description:
              "Disallow importing a workspace-scoped specifier that resolves to no package (typo / nonexistent).",
          },
          messages: {
            unknownWorkspaceImport:
              "Unknown workspace import: '{{specifier}}' resolves to no {{scope}}* package (typo?).",
          },
        },
        createOnce(context: Context) {
          let root = "";
          let compiled: CompiledBoundaries | null = null;

          const checkUnknown: CheckEdge = (specifier, _typeOnly, node) => {
            if (!compiled || compiled.workspaceScopes.length === 0) return;
            const matchedScope = compiled.workspaceScopes.find((scope) =>
              specifier.startsWith(scope),
            );
            if (!matchedScope) return;

            const dir = resolveSpecifierDir(specifier, getPackageIndex(root));
            if (dir !== null) return;

            context.report({
              messageId: "unknownWorkspaceImport",
              data: { specifier, scope: matchedScope },
              node,
            });
          };

          return {
            before() {
              const filename = context.filename;
              root = rootFor(filename, context.cwd);
              compiled = compiledFor(context, root);
              if (
                !compiled ||
                compiled.workspaceScopes.length === 0 ||
                isIgnored(compiled, filename, root)
              ) {
                compiled = null;
                return false;
              }
              if (classifyPath(filename, root, compiled.elements) === null) {
                compiled = null;
                return false;
              }
              return undefined;
            },
            ...buildModuleVisitors(checkUnknown),
          };
        },
      }),
    },
  }),
);

export default plugin;
