// Config layer — validate and compile `settings.boundaries` into the
// structures the generic engine consumes.
//
// The engine (`engine.ts`) is schema-free: it takes ordered `Element[]`
// matchers, allow/disallow maps, and optional path aliases. THIS module is the
// only place the public config schema is parsed and validated (throwing
// actionable `BoundariesConfigError`s on misconfiguration). Pure — no oxlint
// imports, no filesystem access.

import type { AliasEntry, BoundaryTable, Element } from "./engine.js";
export type { AliasEntry, BoundaryTable, Element, Verdict } from "./engine.js";

/** A single `settings.boundaries.elements[]` entry. */
export interface ElementConfig {
  type: string;
  pattern: string | string[];
}

/** A single `settings.boundaries.rules[]` entry. */
export interface RuleConfig {
  from: string | string[];
  allow?: string[];
  disallow?: string[];
  importKind?: "value" | "type";
  message?: string;
}

/** Public `settings.boundaries` configuration shape (for `.oxlintrc.json` or `oxlint.config.ts`). */
export interface BoundariesSettings {
  elements: ElementConfig[];
  rules: RuleConfig[];
  default?: "allow" | "disallow";
  ignore?: string[];
  workspaceScope?: string | string[];
  aliases?: Record<string, string>;
}

/** Compiled, validated config consumed by the oxlint rule layer. */
export interface CompiledBoundaries {
  /** Ordered, first-match-wins element matchers. */
  elements: Element[];
  /** The engine table: ELEMENTS + ALLOW / TYPE_ONLY_ALLOW / DISALLOW maps. */
  table: BoundaryTable;
  /** Verdict for an edge no rule covers. */
  default: "allow" | "disallow";
  /** Compiled matchers for files to skip entirely (root-relative path tests). */
  ignore: Element[];
  /**
   * Primary workspace scope prefix (e.g. `"@scope/"`), or `null` when none is
   * configured or derivable (e.g. single-package or unscoped repos).
   */
  workspaceScope: string | null;
  /** All configured or derived workspace scope prefixes (e.g. `["@acme/", "@shared/"]`). */
  workspaceScopes: string[];
  /** Path alias mappings sorted longest-prefix-first. */
  aliases: AliasEntry[];
  /** Per-edge custom message, or undefined when none was configured. */
  messageFor: (fromType: string, toType: string) => string | undefined;
}

/** Options for {@link compileConfig}. */
export interface CompileConfigOptions {
  /**
   * Workspace package names (from `discoverPackages`) used to derive
   * `workspaceScope` / `workspaceScopes` when omitted from config.
   */
  packageNames?: string[];
}

/** Thrown for any invalid `settings.boundaries`. The message is actionable. */
export class BoundariesConfigError extends Error {
  constructor(message: string) {
    super(`Invalid settings.boundaries: ${message}`);
    this.name = "BoundariesConfigError";
  }
}

function fail(message: string): never {
  throw new BoundariesConfigError(message);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// --- pattern compilation ----------------------------------------------------

function escapeLiteral(literal: string): string {
  return literal.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function globToRegexSource(body: string): string {
  let source = "";
  let i = 0;
  while (i < body.length) {
    if (body.startsWith("**/", i)) {
      source += "(?:.*/)?";
      i += 3;
    } else if (body.startsWith("**", i)) {
      source += ".*";
      i += 2;
    } else if (body[i] === "*") {
      source += "[^/]*";
      i += 1;
    } else if (body[i] === "?") {
      source += "[^/]";
      i += 1;
    } else {
      source += escapeLiteral(body[i] as string);
      i += 1;
    }
  }
  return source;
}

/**
 * Compile an ELEMENT pattern (root-relative directory prefix or glob) to a matcher.
 *
 * Supports literal paths (`packages/core`, `packages/core/**`) and glob segments
 * (`libs/*\/data-access/**`, `apps/**\/src`). Always anchors with `^<pattern>(/|$)`
 * so bare workspace package directories classify cleanly without letting
 * `apps/api` swallow `apps/api-client`.
 */
function compileElementPattern(pattern: string, label: string): (relPath: string) => boolean {
  const normalized = pattern.replaceAll("\\", "/").replace(/^\.\//, "");
  const dir = normalized.replace(/\/\*\*$/, "").replace(/\/+$/, "");
  if (dir === "" || /^[*?/]+$/.test(dir)) {
    fail(`${label} pattern ${JSON.stringify(pattern)} is too broad - name a directory.`);
  }
  const re = new RegExp(`^${globToRegexSource(dir)}(/|$)`);
  return (relPath) => re.test(relPath);
}

/**
 * Compile an IGNORE glob to a matcher against root-relative paths.
 * A trailing `dir/**` also matches the bare `dir` via `(/|$)`.
 */
function compileIgnorePattern(pattern: string): (relPath: string) => boolean {
  const normalized = pattern.replaceAll("\\", "/").replace(/^\.\//, "");
  const trailingTree = normalized.endsWith("/**");
  const body = trailingTree ? normalized.slice(0, -3) : normalized;
  const tail = trailingTree ? "(/|$)" : "$";
  const re = new RegExp(`^${globToRegexSource(body)}${tail}`);
  return (relPath) => re.test(relPath);
}

// --- validation -------------------------------------------------------------

function validateElements(raw: unknown): ElementConfig[] {
  if (!Array.isArray(raw)) fail("`elements` is required and must be an array.");
  if (raw.length === 0) fail("`elements` must be a non-empty array.");
  const seen = new Set<string>();
  const out: ElementConfig[] = [];
  raw.forEach((entry, idx) => {
    if (!isObject(entry)) fail(`elements[${idx}] must be an object.`);
    const { type, pattern } = entry;
    if (typeof type !== "string" || type === "") {
      fail(`elements[${idx}] is missing a string \`type\`.`);
    }
    const isValidString = typeof pattern === "string" && pattern !== "";
    const isValidArray =
      Array.isArray(pattern) &&
      pattern.length > 0 &&
      pattern.every((p) => typeof p === "string" && p !== "");
    if (!isValidString && !isValidArray) {
      fail(
        `elements[${idx}] (type ${JSON.stringify(type)}) is missing a string or non-empty string[] \`pattern\`.`,
      );
    }
    if (seen.has(type)) fail(`duplicate element type ${JSON.stringify(type)}.`);
    seen.add(type);
    out.push({ type, pattern: pattern as string | string[] });
  });
  return out;
}

function validateTypeList(rawList: unknown, fieldLabel: string, knownTypes: Set<string>): string[] {
  if (!Array.isArray(rawList)) {
    fail(`${fieldLabel} must be an array of element type names.`);
  }
  rawList.forEach((to, j) => {
    if (typeof to !== "string" || to === "") {
      fail(`${fieldLabel}[${j}] must be a non-empty string.`);
    }
    if (!knownTypes.has(to)) {
      fail(`${fieldLabel} references unknown element type ${JSON.stringify(to)}.`);
    }
  });
  return rawList as string[];
}

function validateRules(raw: unknown, knownTypes: Set<string>): RuleConfig[] {
  if (!Array.isArray(raw)) fail("`rules` is required and must be an array.");
  const out: RuleConfig[] = [];
  raw.forEach((entry, idx) => {
    if (!isObject(entry)) fail(`rules[${idx}] must be an object.`);
    const { from, allow, disallow, importKind, message } = entry;

    let fromList: string[];
    if (typeof from === "string" && from !== "") {
      fromList = [from];
    } else if (
      Array.isArray(from) &&
      from.length > 0 &&
      from.every((f) => typeof f === "string" && f !== "")
    ) {
      fromList = from as string[];
    } else {
      fail(`rules[${idx}] is missing a string or non-empty string[] \`from\`.`);
    }

    for (const f of fromList) {
      if (!knownTypes.has(f)) {
        fail(`rules[${idx}].from references unknown element type ${JSON.stringify(f)}.`);
      }
    }

    if (allow === undefined && disallow === undefined) {
      fail(
        `rules[${idx}] (from ${JSON.stringify(from)}) is missing an \`allow\` or \`disallow\` array.`,
      );
    }

    const validatedAllow =
      allow !== undefined ? validateTypeList(allow, `rules[${idx}].allow`, knownTypes) : undefined;
    const validatedDisallow =
      disallow !== undefined
        ? validateTypeList(disallow, `rules[${idx}].disallow`, knownTypes)
        : undefined;

    if (importKind !== undefined && importKind !== "value" && importKind !== "type") {
      fail(
        `rules[${idx}].importKind must be "value" or "type" (got ${JSON.stringify(importKind)}).`,
      );
    }
    if (message !== undefined && typeof message !== "string") {
      fail(`rules[${idx}].message must be a string.`);
    }

    out.push({
      from: fromList.length === 1 ? (fromList[0] as string) : fromList,
      ...(validatedAllow !== undefined ? { allow: validatedAllow } : {}),
      ...(validatedDisallow !== undefined ? { disallow: validatedDisallow } : {}),
      ...(importKind !== undefined ? { importKind: importKind as "value" | "type" } : {}),
      ...(message !== undefined ? { message: message as string } : {}),
    });
  });
  return out;
}

function validateAliases(raw: unknown): AliasEntry[] {
  if (raw === undefined) return [];
  if (!isObject(raw)) {
    fail(
      '`aliases` must be an object mapping specifier prefixes to root-relative paths (e.g. { "@/": "src/" }).',
    );
  }
  const entries: AliasEntry[] = [];
  for (const [prefix, targetRaw] of Object.entries(raw)) {
    if (prefix === "") fail("`aliases` keys must be non-empty strings.");
    if (typeof targetRaw !== "string" || targetRaw === "") {
      fail(`aliases[${JSON.stringify(prefix)}] must be a non-empty string.`);
    }
    let target = targetRaw.replaceAll("\\", "/").replace(/^\.\//, "");
    if (prefix.endsWith("/") && !target.endsWith("/")) {
      target += "/";
    }
    entries.push({ prefix, target });
  }
  // Longest prefix wins when one alias is a prefix of another.
  entries.sort((a, b) => b.prefix.length - a.prefix.length);
  return entries;
}

// --- workspaceScope ---------------------------------------------------------

/**
 * Derive the single workspace scope prefix shared by EVERY package name, e.g.
 * `["@acme/core", "@acme/api"]` -> `"@acme/"`. Returns `null` when packages are
 * empty, unscoped, or span multiple scopes.
 */
export function deriveWorkspaceScope(packageNames: string[]): string | null {
  const scopes = new Set<string>();
  for (const name of packageNames) {
    const match = /^(@[^/]+\/)/.exec(name);
    if (!match) return null; // an unscoped package — no single common scope
    scopes.add(match[1] as string);
  }
  if (scopes.size !== 1) return null;
  return [...scopes][0] as string;
}

/**
 * Derive all unique `@scope/` prefixes present across discovered workspace
 * packages, preserving encounter order. Returns `[]` for single-package repos
 * or workspaces with only unscoped packages.
 */
export function deriveWorkspaceScopes(packageNames: string[]): string[] {
  const scopes = new Set<string>();
  for (const name of packageNames) {
    const match = /^(@[^/]+\/)/.exec(name);
    if (match) scopes.add(match[1] as string);
  }
  return [...scopes];
}

// --- entry point ------------------------------------------------------------

/**
 * Validate and compile a raw `settings.boundaries` object into the structures
 * the rule layer consumes. Throws `BoundariesConfigError` with an actionable
 * message on any invalid config.
 */
export function compileConfig(
  raw: unknown,
  options: CompileConfigOptions = {},
): CompiledBoundaries {
  if (!isObject(raw)) {
    fail("settings.boundaries must be an object.");
  }

  const elementConfigs = validateElements(raw.elements);
  const knownTypes = new Set(elementConfigs.map((e) => e.type));
  const ruleConfigs = validateRules(raw.rules, knownTypes);

  // `default`.
  let dflt: "allow" | "disallow" = "disallow";
  if (raw.default !== undefined) {
    if (raw.default !== "allow" && raw.default !== "disallow") {
      fail(`\`default\` must be "allow" or "disallow" (got ${JSON.stringify(raw.default)}).`);
    }
    dflt = raw.default;
  }

  // `ignore`.
  let ignorePatterns: string[] = [];
  if (raw.ignore !== undefined) {
    if (!Array.isArray(raw.ignore)) fail("`ignore` must be an array of glob strings.");
    raw.ignore.forEach((p, idx) => {
      if (typeof p !== "string" || p === "") fail(`ignore[${idx}] must be a non-empty string.`);
    });
    ignorePatterns = raw.ignore as string[];
  }

  // `aliases`.
  const aliases = validateAliases(raw.aliases);

  // `workspaceScope`: explicit string or string[] wins; otherwise derive all
  // `@scope/` prefixes from discovered package names (empty in single-package
  // or unscoped repos).
  let workspaceScopes: string[];
  if (raw.workspaceScope !== undefined) {
    if (typeof raw.workspaceScope === "string") {
      if (raw.workspaceScope === "") {
        fail('`workspaceScope` must be a non-empty string or non-empty string[] (e.g. "@acme/").');
      }
      workspaceScopes = [raw.workspaceScope];
    } else if (
      Array.isArray(raw.workspaceScope) &&
      raw.workspaceScope.length > 0 &&
      raw.workspaceScope.every((s) => typeof s === "string" && s !== "")
    ) {
      workspaceScopes = [...new Set(raw.workspaceScope as string[])];
    } else {
      fail('`workspaceScope` must be a non-empty string or non-empty string[] (e.g. "@acme/").');
    }
  } else {
    workspaceScopes = deriveWorkspaceScopes(options.packageNames ?? []);
  }
  const workspaceScope = workspaceScopes[0] ?? null;

  // Compile element matchers (ordered, first-match-wins preserved).
  const elements: Element[] = elementConfigs.map((e) => {
    const label = `elements[type ${JSON.stringify(e.type)}]`;
    const patterns = (Array.isArray(e.pattern) ? e.pattern : [e.pattern]).map((p) =>
      compileElementPattern(p, label),
    );
    return {
      type: e.type,
      test:
        patterns.length === 1
          ? (patterns[0] as (relPath: string) => boolean)
          : (relPath) => patterns.some((match) => match(relPath)),
    };
  });

  // Compile ignore matchers.
  const ignore: Element[] = ignorePatterns.map((pattern, idx) => ({
    type: `ignore[${idx}]`,
    test: compileIgnorePattern(pattern),
  }));

  // Normalize rules into ALLOW / TYPE_ONLY_ALLOW / DISALLOW / VALUE_DISALLOW /
  // TYPE_DISALLOW maps (union same-`from`, never overwrite).
  const ALLOW: Record<string, Set<string>> = {};
  const TYPE_ONLY_ALLOW: Record<string, Set<string>> = {};
  const DISALLOW: Record<string, Set<string>> = {};
  const VALUE_DISALLOW: Record<string, Set<string>> = {};
  const TYPE_DISALLOW: Record<string, Set<string>> = {};
  const messages = new Map<string, string>();
  const edgeKey = (from: string, to: string) => `${from} ${to}`;

  for (const rule of ruleConfigs) {
    const fromTypes = Array.isArray(rule.from) ? rule.from : [rule.from];
    for (const from of fromTypes) {
      if (rule.allow) {
        const target = rule.importKind === "type" ? TYPE_ONLY_ALLOW : ALLOW;
        const set = (target[from] ??= new Set<string>());
        for (const to of rule.allow) {
          set.add(to);
          if (rule.message !== undefined) messages.set(edgeKey(from, to), rule.message);
        }
      }
      if (rule.disallow) {
        const target =
          rule.importKind === "type"
            ? TYPE_DISALLOW
            : rule.importKind === "value"
              ? VALUE_DISALLOW
              : DISALLOW;
        const set = (target[from] ??= new Set<string>());
        for (const to of rule.disallow) {
          set.add(to);
          if (rule.message !== undefined) messages.set(edgeKey(from, to), rule.message);
        }
      }
    }
  }

  const table: BoundaryTable = {
    ELEMENTS: elements,
    ALLOW,
    TYPE_ONLY_ALLOW,
    DISALLOW,
    VALUE_DISALLOW,
    TYPE_DISALLOW,
  };

  return {
    elements,
    table,
    default: dflt,
    ignore,
    workspaceScope,
    workspaceScopes,
    aliases,
    messageFor: (fromType, toType) => messages.get(edgeKey(fromType, toType)),
  };
}
