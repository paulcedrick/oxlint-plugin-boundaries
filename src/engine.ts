// GENERIC engine module — path classification + matrix evaluation.
//
// Zero repo-specific constants live here. Everything repo-specific (the element
// list, the allow/disallow matrix, the type-only carve-out) is passed in via a
// `table` object. `engine.ts` + `discover.ts` form the reusable engine.
//
// Classification is by FILE PATH, because oxlint exposes no module resolver to
// JS plugins. Both ends of an import are classified to an element type from the
// path alone:
//   - importing file  -> `context.filename` (absolute)
//   - imported target -> relative specifier resolved against the file dir,
//                        configured path alias resolved against the root, OR
//                        a bare workspace specifier mapped to its package entry
//                        path / directory.

import {
  dirname,
  getPackageIndex,
  resolve,
  resolveSpecifierDir,
  resolveSpecifierPath,
} from "./discover.js";

export interface Element {
  type: string;
  test: (relPath: string) => boolean;
}

export interface AliasEntry {
  /** Specifier prefix to match (e.g. `"@/"` or `"~/"`). */
  prefix: string;
  /** Root-relative path prefix replacement (e.g. `"src/"`). */
  target: string;
}

export interface BoundaryTable {
  /** Ordered, specific-before-parent. First matching element wins. */
  ELEMENTS: Element[];
  /** `fromType -> Set(allowed toType)` for VALUE (and type) imports. */
  ALLOW: Record<string, Set<string>>;
  /** `fromType -> Set(allowed toType)` permitted ONLY for `import type` edges. */
  TYPE_ONLY_ALLOW: Record<string, Set<string>>;
  /** `fromType -> Set(disallowed toType)` forbidden for BOTH value and type imports. */
  DISALLOW?: Record<string, Set<string>>;
  /** `fromType -> Set(disallowed toType)` forbidden for VALUE imports only. */
  VALUE_DISALLOW?: Record<string, Set<string>>;
  /** `fromType -> Set(disallowed toType)` forbidden for TYPE imports only. */
  TYPE_DISALLOW?: Record<string, Set<string>>;
}

/** Options for {@link classifyTarget}. */
export interface ClassifyTargetOptions {
  /** Ordered element list. */
  elements: Element[];
  /**
   * Optional scope prefix marking workspace packages (e.g. `"@scope/"`).
   * Retained for backward compatibility; bare workspace packages are matched
   * directly against the discovered workspace package index.
   */
  workspaceScope?: string | null;
  /** Optional list of workspace scope prefixes (e.g. `["@acme/", "@shared/"]`). */
  workspaceScopes?: string[];
  /** Optional path-alias mappings, ordered longest-prefix-first. */
  aliases?: AliasEntry[];
}

/**
 * Normalize an absolute path to forward slashes and strip the monorepo-root
 * prefix, yielding a root-relative path the element tests match against
 * (e.g. `apps/api/src/http/app.ts`).
 *
 * @param absPath absolute path
 * @param root absolute repo/monorepo root
 * @returns root-relative, forward-slashed path
 */
export function toRelative(absPath: string, root: string): string {
  const normAbs = absPath.replaceAll("\\", "/");
  const normRoot = root.replaceAll("\\", "/").replace(/\/+$/, "");
  if (normAbs === normRoot) return "";
  if (normAbs.startsWith(normRoot + "/")) return normAbs.slice(normRoot.length + 1);
  return normAbs; // outside the root — return as-is; element tests just won't match
}

/**
 * Classify an absolute path to an element type, or null if it matches no
 * element. The first matching element in `ELEMENTS` wins, so the table MUST be
 * ordered specific-before-parent.
 *
 * @param absPath absolute path to classify
 * @param root absolute repo/monorepo root
 * @param elements ordered element list
 */
export function classifyPath(absPath: string, root: string, elements: Element[]): string | null {
  const rel = toRelative(absPath, root);
  if (!rel) return null;
  for (const element of elements) {
    if (element.test(rel)) return element.type;
  }
  return null;
}

/**
 * Classify a bare workspace specifier (`@scope/pkg[/sub]` or unscoped `pkg`)
 * to an element type by resolving it to its exported/source entry path first,
 * falling back to its package directory.
 *
 * @param specifier import specifier as written
 * @param root absolute monorepo root
 * @param elements ordered element list
 */
export function classifySpecifier(
  specifier: string,
  root: string,
  elements: Element[],
): string | null {
  const entryPath = resolveSpecifierPath(specifier, root);
  if (!entryPath) return null;
  const fromEntry = classifyPath(entryPath, root, elements);
  if (fromEntry !== null) return fromEntry;
  const pkgDir = resolveSpecifierDir(specifier, getPackageIndex(root));
  if (!pkgDir || pkgDir === entryPath) return null;
  return classifyPath(pkgDir, root, elements);
}

function resolveAlias(specifier: string, root: string, aliases?: AliasEntry[]): string | null {
  if (!aliases || aliases.length === 0) return null;
  for (const { prefix, target } of aliases) {
    if (specifier === prefix || specifier.startsWith(prefix)) {
      const rest = specifier.slice(prefix.length);
      return resolve(root, target + rest);
    }
  }
  return null;
}

/**
 * Resolve an import specifier (relative, configured alias, or bare workspace)
 * to the element type of its target. Returns null for external deps (`zod`,
 * `hono`, …) and for anything that classifies to no element.
 *
 * @param specifier import specifier as written
 * @param fromFile absolute path of the importing file
 * @param root absolute repo/monorepo root
 * @param options elements, optional aliases, and optional workspace scope(s)
 */
export function classifyTarget(
  specifier: string,
  fromFile: string,
  root: string,
  { elements, aliases }: ClassifyTargetOptions,
): string | null {
  if (specifier.startsWith(".")) {
    const abs = resolve(dirname(fromFile), specifier);
    return classifyPath(abs, root, elements);
  }
  const aliased = resolveAlias(specifier, root, aliases);
  if (aliased !== null) {
    return classifyPath(aliased, root, elements);
  }
  return classifySpecifier(specifier, root, elements);
}

export interface Verdict {
  allowed: boolean;
  reason: "self" | "value-allow" | "type-allow" | "default-allow" | "disallow";
}

/**
 * Evaluate whether `fromType` may import `toType` given the import kind.
 *
 * Rules:
 *   - self (`toType === fromType`)                 -> allowed (intra-element).
 *   - explicit `DISALLOW` / `VALUE_DISALLOW` /
 *     `TYPE_DISALLOW`                              -> disallowed (takes precedence).
 *   - `ALLOW[fromType]` contains `toType`          -> allowed (value + type edge).
 *   - `typeOnly` AND `TYPE_ONLY_ALLOW[fromType]`
 *     contains `toType`                            -> allowed (type-only carve-out).
 *   - otherwise                                    -> `defaultVerdict` decides.
 *
 * @param fromType element type of the importing file
 * @param toType element type of the imported target
 * @param typeOnly whether the import is type-only
 * @param table the compiled boundary table
 * @param defaultVerdict verdict for edges uncovered by any rule (default `"disallow"`)
 */
export function evaluate(
  fromType: string,
  toType: string,
  typeOnly: boolean,
  table: BoundaryTable,
  defaultVerdict: "allow" | "disallow" = "disallow",
): Verdict {
  if (toType === fromType) return { allowed: true, reason: "self" };
  if (table.DISALLOW?.[fromType]?.has(toType)) {
    return { allowed: false, reason: "disallow" };
  }
  if (!typeOnly && table.VALUE_DISALLOW?.[fromType]?.has(toType)) {
    return { allowed: false, reason: "disallow" };
  }
  if (typeOnly && table.TYPE_DISALLOW?.[fromType]?.has(toType)) {
    return { allowed: false, reason: "disallow" };
  }
  if (table.ALLOW[fromType]?.has(toType)) return { allowed: true, reason: "value-allow" };
  if (typeOnly && table.TYPE_ONLY_ALLOW[fromType]?.has(toType)) {
    return { allowed: true, reason: "type-allow" };
  }
  if (defaultVerdict === "allow") return { allowed: true, reason: "default-allow" };
  return { allowed: false, reason: "disallow" };
}
