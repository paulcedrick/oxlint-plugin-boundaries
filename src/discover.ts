// GENERIC engine module — workspace discovery and package entry resolution.
//
// Zero repo-specific constants live here. `discover.ts` + `engine.ts` form the
// reusable path-based classification engine; the boundary table is passed in.
//
// oxlint's JS plugin layer exposes no built-in module resolver, so both ends of
// an import are classified by FILE PATH. To turn a bare workspace specifier
// (e.g. `@scope/core` or `@scope/core/utils`) into a path inside the monorepo,
// we discover workspace packages from `pnpm-workspace.yaml` or `package.json`
// `workspaces`, index `name -> package`, and resolve exported/source entry
// paths when declared (falling back to the package directory).

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";

export interface DiscoveredPackage {
  name: string;
  dir: string;
}

interface PackageJson {
  name?: unknown;
  workspaces?: unknown;
  exports?: unknown;
  source?: unknown;
  module?: unknown;
  main?: unknown;
  types?: unknown;
  typings?: unknown;
  nx?: unknown;
}

interface PackageMetadata {
  name: string;
  dir: string;
  pkg: PackageJson;
}

const SKIP_DIRS = new Set(["node_modules", ".git", ".hg", ".svn"]);
const EXPORT_CONDITIONS = [
  "source",
  "development",
  "types",
  "typescript",
  "import",
  "module",
  "default",
  "node",
  "require",
] as const;

const SOURCE_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];

/**
 * Walk up from `startDir` to the monorepo root: the nearest ancestor that
 * contains `pnpm-workspace.yaml` or a `package.json` declaring `"workspaces"`.
 * Falls back to `fallback` (typically `context.cwd`) when no such ancestor
 * exists (e.g. single-package repositories).
 *
 * Keying off the file path (not cwd) keeps classification cwd-independent.
 */
export function findWorkspaceRoot(startDir: string, fallback: string): string {
  let dir = startDir;
  // Guard against symlink / root loops: stop when `dirname` stops changing.
  for (;;) {
    if (existsSync(join(dir, "pnpm-workspace.yaml"))) return dir;
    const pkgPath = join(dir, "package.json");
    if (existsSync(pkgPath)) {
      try {
        const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as PackageJson;
        if (pkg && pkg.workspaces !== undefined) return dir;
      } catch {
        // Unreadable/invalid package.json — keep walking up.
      }
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return fallback;
}

// --- pnpm-workspace.yaml minimal parser (zero runtime dependencies) ---------

function stripYamlComment(raw: string): string {
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (quote === '"' && ch === "\\") {
      i += 1;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (ch === "#" && (i === 0 || /\s/.test(raw[i - 1] ?? ""))) {
      return raw.slice(0, i);
    }
  }
  return raw;
}

function parseYamlScalar(raw: string): string | null {
  const trimmed = stripYamlComment(raw).trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) {
    return trimmed.slice(1, -1).replaceAll("''", "'");
  }
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    return trimmed.slice(1, -1).replaceAll('\\"', '"').replaceAll("\\\\", "\\");
  }
  // Reject YAML structural tokens that aren't plain scalars.
  if (/^[|>&*{}[\],]/.test(trimmed)) return null;
  return trimmed;
}

function splitYamlFlowSequence(inner: string): string[] {
  const items: string[] = [];
  let start = 0;
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i];
    if (quote === '"' && ch === "\\") {
      i += 1;
    } else if (quote && ch === quote) {
      quote = null;
    } else if (!quote && (ch === "'" || ch === '"')) {
      quote = ch;
    } else if (!quote && ch === ",") {
      items.push(inner.slice(start, i));
      start = i + 1;
    }
  }
  items.push(inner.slice(start));
  return items;
}

function readPnpmWorkspaceGlobs(root: string): string[] {
  const yamlPath = join(root, "pnpm-workspace.yaml");
  if (!existsSync(yamlPath)) return [];
  let text: string;
  try {
    text = readFileSync(yamlPath, "utf8");
  } catch {
    return [];
  }

  const lines = text.split(/\r?\n/);
  const keyIdx = lines.findIndex((line) => /^\s*packages\s*:/.test(line));
  if (keyIdx === -1) return [];

  const keyLine = lines[keyIdx] ?? "";
  const keyIndent = keyLine.length - keyLine.trimStart().length;
  const afterColon = stripYamlComment(keyLine.slice(keyLine.indexOf(":") + 1)).trim();

  // Inline / multi-line flow sequence: `packages: ["apps/*", "packages/*"]`
  if (afterColon.startsWith("[")) {
    let seq = afterColon;
    let close = seq.indexOf("]");
    for (let i = keyIdx + 1; close === -1 && i < lines.length; i += 1) {
      seq += ` ${stripYamlComment(lines[i] ?? "").trim()}`;
      close = seq.indexOf("]");
    }
    if (close === -1) return [];
    const globs: string[] = [];
    for (const part of splitYamlFlowSequence(seq.slice(1, close))) {
      const scalar = parseYamlScalar(part);
      if (scalar) globs.push(scalar);
    }
    return globs;
  }

  // Block sequence:
  //   packages:
  //     - "apps/*"
  //     - "!**/test/**"
  const globs: string[] = [];
  for (let i = keyIdx + 1; i < lines.length; i += 1) {
    const rawLine = lines[i] ?? "";
    const stripped = stripYamlComment(rawLine);
    if (!stripped.trim()) continue;
    const indent = rawLine.length - rawLine.trimStart().length;
    const trimmed = stripped.trimStart();
    if (indent < keyIndent || (indent === keyIndent && !trimmed.startsWith("-"))) {
      break;
    }
    if (!trimmed.startsWith("-")) continue;
    const afterDash = trimmed.slice(1);
    if (afterDash.length > 0 && !/^\s/.test(afterDash)) continue;
    const scalar = parseYamlScalar(afterDash);
    if (scalar) globs.push(scalar);
  }
  return globs;
}

/**
 * Read workspace glob patterns from `pnpm-workspace.yaml` (if present) or
 * root `package.json` `workspaces` (both array and `{ packages: [...] }` forms).
 */
function readWorkspaceGlobs(root: string): string[] {
  const pnpmGlobs = readPnpmWorkspaceGlobs(root);
  if (pnpmGlobs.length > 0) return pnpmGlobs;

  try {
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as PackageJson;
    const ws = pkg.workspaces;
    if (Array.isArray(ws)) return ws.filter((g): g is string => typeof g === "string");
    if (ws && typeof ws === "object" && Array.isArray((ws as { packages?: unknown }).packages)) {
      return (ws as { packages: unknown[] }).packages.filter(
        (g): g is string => typeof g === "string",
      );
    }
  } catch {
    // fall through
  }
  return [];
}

// --- workspace glob matching & expansion ------------------------------------

function escapeRegExp(literal: string): string {
  return literal.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function compileSegmentGlob(segment: string): RegExp {
  let src = "^";
  for (const ch of segment) {
    if (ch === "*") src += "[^/]*";
    else if (ch === "?") src += "[^/]";
    else src += escapeRegExp(ch);
  }
  src += "$";
  return new RegExp(src);
}

function compileRelGlob(pattern: string): RegExp {
  const normalized = pattern.replaceAll("\\", "/").replace(/^\.\//, "").replace(/\/+$/, "");
  let source = "";
  let i = 0;
  while (i < normalized.length) {
    if (normalized.startsWith("**/", i)) {
      source += "(?:.*/)?";
      i += 3;
    } else if (normalized.startsWith("/**", i)) {
      source += "(?:/.*)?";
      i += 3;
    } else if (normalized.startsWith("**", i)) {
      source += ".*";
      i += 2;
    } else if (normalized[i] === "*") {
      source += "[^/]*";
      i += 1;
    } else if (normalized[i] === "?") {
      source += "[^/]";
      i += 1;
    } else {
      source += escapeRegExp(normalized[i] as string);
      i += 1;
    }
  }
  return new RegExp(`^${source}$`);
}

function listSubdirs(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return [];
  }
  for (const entry of entries) {
    if (entry.startsWith(".") || SKIP_DIRS.has(entry)) continue;
    const child = join(dir, entry);
    try {
      if (statSync(child).isDirectory()) out.push(child);
    } catch {
      // ignore unreadable entries
    }
  }
  return out;
}

function expandSegments(baseDir: string, segments: string[], idx: number, out: Set<string>): void {
  if (idx >= segments.length) {
    if (existsSync(baseDir)) out.add(baseDir);
    return;
  }

  const seg = segments[idx] as string;
  if (seg === "**") {
    // Match zero segments (current directory) AND recurse into subdirectories.
    expandSegments(baseDir, segments, idx + 1, out);
    for (const child of listSubdirs(baseDir)) {
      expandSegments(child, segments, idx, out);
    }
    return;
  }

  if (!seg.includes("*") && !seg.includes("?")) {
    const next = resolve(baseDir, seg);
    if (existsSync(next)) {
      try {
        if (statSync(next).isDirectory()) {
          expandSegments(next, segments, idx + 1, out);
        }
      } catch {
        // ignore unreadable entries
      }
    }
    return;
  }

  const matcher = compileSegmentGlob(seg);
  for (const child of listSubdirs(baseDir)) {
    const name = child.slice(baseDir.length + 1);
    if (matcher.test(name)) {
      expandSegments(child, segments, idx + 1, out);
    }
  }
}

function expandPositiveGlob(root: string, glob: string): string[] {
  const normalized = glob.replaceAll("\\", "/").replace(/^\.\//, "").replace(/\/+$/, "");
  if (!normalized || normalized === ".") return [];
  const segments = normalized.split("/").filter(Boolean);
  const matched = new Set<string>();
  expandSegments(root, segments, 0, matched);
  return [...matched];
}

function toPosixRel(absPath: string, root: string): string {
  return relative(root, absPath).replaceAll("\\", "/");
}

function expandWorkspaceGlobs(root: string, globs: string[]): string[] {
  const included = new Set<string>();
  for (const rawGlob of globs) {
    const trimmed = rawGlob.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith("!")) {
      const negPattern = trimmed.slice(1).trim();
      if (!negPattern) continue;
      const re = compileRelGlob(negPattern);
      for (const dir of included) {
        if (re.test(toPosixRel(dir, root))) {
          included.delete(dir);
        }
      }
    } else {
      for (const dir of expandPositiveGlob(root, trimmed)) {
        included.add(dir);
      }
    }
  }
  return [...included];
}

/**
 * Discover every workspace package under `root`: read each candidate dir's
 * `package.json` and pair its `name` with its absolute directory.
 */
export function discoverPackages(root: string): DiscoveredPackage[] {
  return discoverPackageMetadata(root).map(({ name, dir }) => ({ name, dir }));
}

function discoverPackageMetadata(root: string): PackageMetadata[] {
  const packages: PackageMetadata[] = [];
  const seen = new Set<string>();
  for (const dir of expandWorkspaceGlobs(root, readWorkspaceGlobs(root))) {
    if (seen.has(dir)) continue;
    seen.add(dir);
    try {
      const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as PackageJson;
      if (pkg && typeof pkg.name === "string" && pkg.name !== "") {
        packages.push({ name: pkg.name, dir, pkg });
      }
    } catch {
      // No/invalid package.json in this dir — not a package; skip.
    }
  }
  return packages;
}

/**
 * Memoized workspace indexes per monorepo root so filesystem scans run once
 * across all linted files (mirrors oxlint's once-per-process `createOnce`).
 */
const indexCache = new Map<string, Map<string, string>>();
const metadataCache = new Map<string, Map<string, PackageMetadata>>();

function getPackageMetadataIndex(root: string): Map<string, PackageMetadata> {
  const cached = metadataCache.get(root);
  if (cached) return cached;
  const meta = new Map<string, PackageMetadata>();
  const dirIndex = new Map<string, string>();
  for (const entry of discoverPackageMetadata(root)) {
    meta.set(entry.name, entry);
    dirIndex.set(entry.name, entry.dir);
  }
  metadataCache.set(root, meta);
  indexCache.set(root, dirIndex);
  return meta;
}

export function getPackageIndex(root: string): Map<string, string> {
  const cached = indexCache.get(root);
  if (cached) return cached;
  getPackageMetadataIndex(root);
  return indexCache.get(root) ?? new Map<string, string>();
}

/**
 * Resolve a bare package specifier to its package directory via the index.
 *
 * Handles subpath specifiers (`@scope/pkg/sub`) by matching the longest
 * package name that the specifier equals or starts with (`name + "/"`).
 */
export function resolveSpecifierDir(specifier: string, index: Map<string, string>): string | null {
  const exact = index.get(specifier);
  if (exact) return exact;
  let bestDir: string | null = null;
  let bestLen = -1;
  for (const [name, dir] of index) {
    const prefix = name + "/";
    if (specifier.startsWith(prefix) && name.length > bestLen) {
      bestDir = dir;
      bestLen = name.length;
    }
  }
  return bestDir;
}

// --- package exports / source entry resolution ------------------------------

function extractExportTarget(value: unknown): string | null {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    for (const item of value) {
      const target = extractExportTarget(item);
      if (target) return target;
    }
    return null;
  }
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    for (const cond of EXPORT_CONDITIONS) {
      if (Object.hasOwn(record, cond)) {
        const target = extractExportTarget(record[cond]);
        if (target) return target;
      }
    }
    for (const val of Object.values(record)) {
      const target = extractExportTarget(val);
      if (target) return target;
    }
  }
  return null;
}

function isSubpathMap(record: Record<string, unknown>): boolean {
  const keys = Object.keys(record);
  return keys.length > 0 && keys.every((k) => k.startsWith("."));
}

function resolveExportsField(exportsField: unknown, subpathKey: string): string | null {
  if (exportsField === undefined || exportsField === null) return null;
  if (typeof exportsField === "string" || Array.isArray(exportsField)) {
    return subpathKey === "." ? extractExportTarget(exportsField) : null;
  }
  if (typeof exportsField !== "object") return null;

  const record = exportsField as Record<string, unknown>;
  if (!isSubpathMap(record)) {
    // Conditional object shorthand for the root export `.`
    return subpathKey === "." ? extractExportTarget(record) : null;
  }

  // Exact subpath match.
  if (Object.hasOwn(record, subpathKey)) {
    return extractExportTarget(record[subpathKey]);
  }

  // Pattern match (e.g. `"./*": "./src/*.ts"`), longest static prefix wins.
  let bestTarget: string | null = null;
  let bestPrefixLen = -1;
  for (const [key, val] of Object.entries(record)) {
    const starIdx = key.indexOf("*");
    if (starIdx === -1) continue;
    const prefix = key.slice(0, starIdx);
    const suffix = key.slice(starIdx + 1);
    if (
      subpathKey.startsWith(prefix) &&
      subpathKey.endsWith(suffix) &&
      subpathKey.length >= prefix.length + suffix.length &&
      prefix.length > bestPrefixLen
    ) {
      const matched = subpathKey.slice(prefix.length, subpathKey.length - suffix.length);
      const rawTarget = extractExportTarget(val);
      if (rawTarget) {
        bestTarget = rawTarget.replaceAll("*", matched);
        bestPrefixLen = prefix.length;
      }
    }
  }
  return bestTarget;
}

function resolveInsidePackage(pkgDir: string, relTarget: string): string | null {
  const abs = resolve(pkgDir, relTarget);
  const rel = relative(pkgDir, abs);
  if (rel.startsWith("..") || rel.startsWith(sep)) return null;
  return abs;
}

function resolveExistingSubpath(pkgDir: string, subpath: string): string | null {
  const candidate = resolveInsidePackage(pkgDir, subpath);
  if (!candidate) return null;
  if (existsSync(candidate)) return candidate;
  for (const ext of SOURCE_EXTENSIONS) {
    if (existsSync(candidate + ext)) return candidate + ext;
  }
  return null;
}

function readNxSourceRoot(pkg: PackageJson, pkgDir: string, root: string): string | null {
  const nx = pkg.nx;
  if (
    nx &&
    typeof nx === "object" &&
    typeof (nx as { sourceRoot?: unknown }).sourceRoot === "string"
  ) {
    const sr = (nx as { sourceRoot: string }).sourceRoot;
    const fromRoot = resolve(root, sr);
    if (relative(pkgDir, fromRoot).startsWith("..")) {
      return resolveInsidePackage(pkgDir, sr);
    }
    return fromRoot;
  }
  const projectJsonPath = join(pkgDir, "project.json");
  if (existsSync(projectJsonPath)) {
    try {
      const projectJson = JSON.parse(readFileSync(projectJsonPath, "utf8")) as {
        sourceRoot?: unknown;
      };
      if (typeof projectJson.sourceRoot === "string") {
        const fromRoot = resolve(root, projectJson.sourceRoot);
        if (!relative(pkgDir, fromRoot).startsWith("..")) return fromRoot;
      }
    } catch {
      // ignore invalid project.json
    }
  }
  return null;
}

/**
 * Resolve a bare workspace specifier (`@scope/pkg` or `@scope/pkg/sub`) to its
 * best target path inside the monorepo:
 *   1. Matching `package.json#exports` target (preferring source/types/import).
 *   2. For root imports (`.`): `package.json#source`, `nx.sourceRoot` /
 *      `project.json#sourceRoot`, `module`, `main`, `types`/`typings`.
 *   3. For subpath imports: direct on-disk file/dir inside the package.
 *   4. Falls back to the package's root directory so directory-level elements
 *      always classify even when no entry metadata exists.
 *
 * Returns `null` when `specifier` does not match any workspace package.
 */
export function resolveSpecifierPath(specifier: string, root: string): string | null {
  const metaIndex = getPackageMetadataIndex(root);
  let matched: PackageMetadata | null = null;
  let subpath = "";

  const exact = metaIndex.get(specifier);
  if (exact) {
    matched = exact;
  } else {
    let bestLen = -1;
    for (const [name, entry] of metaIndex) {
      const prefix = name + "/";
      if (specifier.startsWith(prefix) && name.length > bestLen) {
        matched = entry;
        subpath = specifier.slice(prefix.length);
        bestLen = name.length;
      }
    }
  }
  if (!matched) return null;

  const { dir, pkg } = matched;
  const subpathKey = subpath ? `./${subpath}` : ".";

  // 1. Check `exports` first; for root imports without a `source` export
  //    condition, prefer top-level `pkg.source` if declared (e.g. dual
  //    source + dist packages).
  if (!subpath && typeof pkg.source === "string" && pkg.source !== "") {
    const abs = resolveInsidePackage(dir, pkg.source);
    if (abs) return abs;
  }

  const exportTarget = resolveExportsField(pkg.exports, subpathKey);
  if (exportTarget) {
    const abs = resolveInsidePackage(dir, exportTarget);
    if (abs) return abs;
  }

  // 2. For subpath imports, try resolving the subpath directly on disk.
  if (subpath) {
    const direct = resolveExistingSubpath(dir, subpath);
    if (direct) return direct;
    return dir;
  }

  // 3. For root imports, check nx sourceRoot / module / main / types.
  const nxSourceRoot = readNxSourceRoot(pkg, dir, root);
  if (nxSourceRoot) return nxSourceRoot;

  for (const field of [pkg.module, pkg.main, pkg.types, pkg.typings]) {
    if (typeof field === "string" && field !== "") {
      const abs = resolveInsidePackage(dir, field);
      if (abs) return abs;
    }
  }

  return dir;
}

// Re-export for callers that build paths relative to a file.
export { dirname, resolve, sep };
