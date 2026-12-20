#!/usr/bin/env bun
// SPDX-License-Identifier: Apache-2.0
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const packagesDir = join(root, "packages");

interface PkgMeta {
  dir: string;
  name: string;
  deps: string[];
}

const pkgs: PkgMeta[] = readdirSync(packagesDir)
  .sort()
  .map((dir) => {
    const raw = JSON.parse(readFileSync(join(packagesDir, dir, "package.json"), "utf8")) as {
      name: string;
      dependencies?: Record<string, string>;
    };
    const deps = Object.keys(raw.dependencies ?? {})
      .filter((d) => d.startsWith("@belljar/"))
      .map((d) => d.replace(/^@belljar\//, ""))
      .sort();
    return { dir, name: raw.name, deps };
  });

const errors: string[] = [];

const dagFiles = ["docs/ARCHITECTURE.md"];
for (const rel of dagFiles) {
  const content = readFileSync(join(root, rel), "utf8");
  if (content.includes("9-Package") || content.includes("9-package")) {
    errors.push(`${rel}: still mentions stale 9-package DAG (actual count: ${pkgs.length})`);
  }
  if (!content.includes(`${pkgs.length}-package`) && !content.includes(`${pkgs.length}-Package`)) {
    errors.push(`${rel}: missing ${pkgs.length}-package DAG heading`);
  }
  for (const pkg of pkgs) {
    const regex = new RegExp(`^L\\d+\\s+${pkg.dir}\\b(.*)$`, "m");
    const match = content.match(regex);
    if (!match) {
      errors.push(`${rel}: missing DAG entry for package "${pkg.dir}"`);
      continue;
    }
    const rest = match[1] ?? "";
    if (pkg.deps.length === 0) {
      if (rest.includes("->")) {
        errors.push(`${rel}: package "${pkg.dir}" has 0 workspace deps but DAG lists edges: ${rest.trim()}`);
      }
    } else {
      const arrowIdx = rest.indexOf("->");
      if (arrowIdx < 0) {
        errors.push(`${rel}: package "${pkg.dir}" missing "-> ${pkg.deps.join(", ")}"`);
      } else {
        const listed = rest
          .slice(arrowIdx + 2)
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)
          .sort();
        if (listed.join(",") !== pkg.deps.join(",")) {
          errors.push(
            `${rel}: package "${pkg.dir}" deps mismatch (doc=[${listed.join(", ")}] actual=[${pkg.deps.join(", ")}])`,
          );
        }
      }
    }
  }
}

const readme = readFileSync(join(root, "README.md"), "utf8");
if (readme.includes("52-signal") || readme.includes("52/52")) {
  errors.push("README.md: contains stale 52-signal claim");
}
if (readme.includes("9-package")) {
  errors.push("README.md: contains stale 9-package claim");
}
if (!readme.includes("docs/DEPLOYMENT.md")) {
  errors.push("README.md: missing link to docs/DEPLOYMENT.md");
}

const staleTermDocs = [
  "README.md",
  "AGENTS.md",
  "docs/SANDBOX.md",
  "docs/ARCHITECTURE.md",
  "docs/DEPLOYMENT.md",
];
for (const rel of staleTermDocs) {
  const content = readFileSync(join(root, rel), "utf8");
  if (content.includes("uffd-pager")) {
    errors.push(`${rel}: contains stale uffd-pager reference`);
  }
  if (content.includes("os_snapshot")) {
    errors.push(`${rel}: contains stale os_snapshot reference`);
  }
  if (rel === "AGENTS.md" && (content.includes("9-Package") || content.includes("9-package"))) {
    errors.push(`${rel}: contains stale 9-package claim`);
  }
}

function listTrackedFiles(...patterns: string[]): string[] {
  const out = execFileSync("git", ["ls-files", "-z", "--", ...patterns], { cwd: root });
  return out
    .toString("utf8")
    .split("\0")
    .filter((entry) => entry.length > 0 && existsSync(join(root, entry)))
    .sort();
}

function stripInlineCode(line: string): string {
  return line.replace(/`[^`]*`/g, (match) => " ".repeat(match.length));
}

function slugifyGitHubHeading(rawHeading: string): string {
  const withoutTrailingHashes = rawHeading.replace(/\s+#+\s*$/, "").trim();
  const unwrappedLinks = withoutTrailingHashes.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1");
  const withoutMarkup = unwrappedLinks.replace(/<[^>]+>/g, "").replace(/[`*]/g, "");
  return withoutMarkup
    .toLowerCase()
    .trim()
    .replace(/[^\p{L}\p{N}_\-\s]/gu, "")
    .replace(/ /g, "-");
}

function extractHeadingAnchors(content: string): Set<string> {
  const anchors = new Set<string>();
  const counts = new Map<string, number>();
  let fenceChar: string | null = null;
  let fenceLen = 0;

  for (const rawLine of content.split(/\r?\n/)) {
    const trimmed = rawLine.trimStart();
    const fenceMatch = /^(`{3,}|~{3,})/.exec(trimmed);
    if (fenceMatch) {
      const marker = fenceMatch[1] ?? "";
      const ch = marker[0] ?? "";
      if (fenceChar === null) {
        fenceChar = ch;
        fenceLen = marker.length;
      } else if (
        fenceChar === ch &&
        marker.length >= fenceLen &&
        trimmed.slice(marker.length).trim() === ""
      ) {
        fenceChar = null;
        fenceLen = 0;
      }
      continue;
    }
    if (fenceChar !== null) continue;

    const headingMatch = /^#{1,6}\s+(.+)$/.exec(rawLine);
    if (!headingMatch) continue;
    const base = slugifyGitHubHeading(headingMatch[1] ?? "");
    if (!base) continue;
    const seen = counts.get(base) ?? 0;
    const slug = seen === 0 ? base : `${base}-${seen}`;
    counts.set(base, seen + 1);
    anchors.add(slug);
  }

  return anchors;
}

interface MarkdownLink {
  line: number;
  target: string;
}

function extractMarkdownLinks(content: string): MarkdownLink[] {
  const links: MarkdownLink[] = [];
  let fenceChar: string | null = null;
  let fenceLen = 0;
  const lines = content.split(/\r?\n/);

  for (let idx = 0; idx < lines.length; idx++) {
    const rawLine = lines[idx] ?? "";
    const trimmed = rawLine.trimStart();
    const fenceMatch = /^(`{3,}|~{3,})/.exec(trimmed);
    if (fenceMatch) {
      const marker = fenceMatch[1] ?? "";
      const ch = marker[0] ?? "";
      if (fenceChar === null) {
        fenceChar = ch;
        fenceLen = marker.length;
      } else if (
        fenceChar === ch &&
        marker.length >= fenceLen &&
        trimmed.slice(marker.length).trim() === ""
      ) {
        fenceChar = null;
        fenceLen = 0;
      }
      continue;
    }
    if (fenceChar !== null) continue;

    const cleanLine = stripInlineCode(rawLine);
    const linkRe = /\]\(([^)\s]+)(?:\s+(?:"[^"]*"|'[^']*'))?\)/g;
    for (;;) {
      const match = linkRe.exec(cleanLine);
      if (!match) break;
      const rawTarget = (match[1] ?? "").replace(/^<|>$/g, "");
      if (rawTarget.length > 0) {
        links.push({ line: idx + 1, target: rawTarget });
      }
    }
  }

  return links;
}

const moduleMapRel = "docs/MODULE_MAP.md";
const moduleMapPath = join(root, moduleMapRel);
let checkedModuleMapPaths = 0;

if (!existsSync(moduleMapPath)) {
  errors.push(
    `${moduleMapRel}: missing module map; create it covering all ${pkgs.length} workspace packages`,
  );
} else {
  const moduleMapContent = readFileSync(moduleMapPath, "utf8");
  for (const pkg of pkgs) {
    const pkgSpec = `@belljar/${pkg.dir}`;
    if (!moduleMapContent.includes(pkgSpec)) {
      errors.push(`${moduleMapRel}: missing coverage for workspace package "${pkgSpec}"`);
    }
  }

  const listedSources = new Set<string>();
  let owner: string | undefined;
  let fenceChar: string | null = null;
  let fenceLen = 0;
  const mapLines = moduleMapContent.split(/\r?\n/);
  const backtickPathRe = /`((?:packages|scripts|tests)\/[^`]+)`/g;
  for (let idx = 0; idx < mapLines.length; idx++) {
    const rawLine = mapLines[idx] ?? "";
    const trimmed = rawLine.trimStart();
    const fenceMatch = /^(`{3,}|~{3,})/.exec(trimmed);
    if (fenceMatch) {
      const marker = fenceMatch[1] ?? "";
      const ch = marker[0] ?? "";
      if (fenceChar === null) {
        fenceChar = ch;
        fenceLen = marker.length;
      } else if (
        fenceChar === ch &&
        marker.length >= fenceLen &&
        trimmed.slice(marker.length).trim() === ""
      ) {
        fenceChar = null;
        fenceLen = 0;
      }
      continue;
    }
    if (fenceChar !== null) continue;

    if (/^#{1,3}\s/.test(rawLine)) owner = /^### `@belljar\/([\w-]+)`/.exec(rawLine)?.[1];
    for (const match of rawLine.matchAll(backtickPathRe)) {
      const relPath = (match[1] ?? "").trim();
      if (!relPath) continue;
      if (owner && relPath.startsWith(`packages/${owner}/src/`)) listedSources.add(relPath);
      checkedModuleMapPaths += 1;
      if (!existsSync(join(root, relPath))) {
        errors.push(
          `${moduleMapRel}:${idx + 1}: stale path "${relPath}" does not exist on disk; update ${moduleMapRel} to match the current tree`,
        );
      }
    }
  }

  // Include new files before staging, as well as tracked sources. Generated clients have their own checks.
  for (const { dir, name } of pkgs) {
    const src = `packages/${dir}/src`;
    for (const path of readdirSync(join(root, src), { recursive: true, withFileTypes: true })) {
      if (!path.isFile() || !path.name.endsWith(".ts") || path.name.endsWith(".d.ts")) continue;
      const file = relative(root, join(path.parentPath, path.name)).replaceAll("\\", "/");
      if (file.startsWith(`${src}/generated/`)) continue;
      if (!listedSources.has(file)) errors.push(`${moduleMapRel}: missing source "${file}" under ${name}`);
    }
  }

  if (checkedModuleMapPaths === 0) {
    errors.push(`${moduleMapRel}: no repo-relative paths verified under packages/, scripts/, or tests/`);
  }
}

const EM_DASH = "\u2014";
const emDashFiles = Array.from(
  new Set([...listTrackedFiles("*.md", "*.html"), ...(existsSync(moduleMapPath) ? [moduleMapRel] : [])]),
).sort();
for (const rel of emDashFiles) {
  const lines = readFileSync(join(root, rel), "utf8").split(/\r?\n/);
  lines.forEach((line, idx) => {
    if (line.includes(EM_DASH))
      errors.push(`${rel}:${idx + 1}: contains an em dash (U+2014); rewrite the sentence`);
  });
}

const trackedMdFiles = Array.from(
  new Set([...listTrackedFiles("*.md"), ...(existsSync(moduleMapPath) ? [moduleMapRel] : [])]),
).sort();
const anchorCache = new Map<string, Set<string>>();

function getAnchorsForFile(absPath: string): Set<string> {
  const cached = anchorCache.get(absPath);
  if (cached) return cached;
  const parsed = extractHeadingAnchors(readFileSync(absPath, "utf8"));
  anchorCache.set(absPath, parsed);
  return parsed;
}

let checkedLinks = 0;
for (const rel of trackedMdFiles) {
  const absPath = join(root, rel);
  const content = readFileSync(absPath, "utf8");
  const links = extractMarkdownLinks(content);

  for (const link of links) {
    const target = link.target;
    if (
      target.startsWith("http://") ||
      target.startsWith("https://") ||
      target.startsWith("mailto:") ||
      target.startsWith("tel:") ||
      target.startsWith("data:")
    ) {
      continue;
    }

    checkedLinks += 1;
    const hashIdx = target.indexOf("#");
    const rawPathPart = hashIdx >= 0 ? target.slice(0, hashIdx) : target;
    const rawAnchorPart = hashIdx >= 0 ? target.slice(hashIdx + 1) : "";

    let pathPart = rawPathPart;
    let anchorPart = rawAnchorPart;
    try {
      pathPart = decodeURIComponent(rawPathPart);
      anchorPart = decodeURIComponent(rawAnchorPart);
    } catch (error) {
      if (!(error instanceof URIError)) throw error;
      // Keep malformed percent-encoding literal.
    }

    const targetAbsPath = pathPart.length === 0 ? absPath : resolve(dirname(absPath), pathPart);
    if (!existsSync(targetAbsPath)) {
      errors.push(`${rel}:${link.line}: broken relative link "${target}" (target not found)`);
      continue;
    }

    if (anchorPart.length > 0 && targetAbsPath.endsWith(".md") && statSync(targetAbsPath).isFile()) {
      const targetAnchors = getAnchorsForFile(targetAbsPath);
      if (!targetAnchors.has(anchorPart)) {
        const targetRel = relative(root, targetAbsPath);
        errors.push(`${rel}:${link.line}: broken anchor "#${anchorPart}" in ${targetRel}`);
      }
    }
  }
}

if (errors.length > 0) {
  console.error("Documentation consistency check failed:");
  for (const err of errors) {
    console.error(`  - ${err}`);
  }
  process.exit(1);
}

console.log(
  `check-docs: PASS (${pkgs.length} packages verified across ${dagFiles.length} DAG docs & ${moduleMapRel}, ` +
    `${checkedModuleMapPaths} module-map paths verified, ` +
    `${checkedLinks} relative links & anchors verified across ${trackedMdFiles.length} markdown files)`,
);
