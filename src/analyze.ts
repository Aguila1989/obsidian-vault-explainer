import { App, TFile, TFolder } from "obsidian";

/** One folder-tree line, already indented for display. */
export interface FolderTreeLine {
  depth: number;
  name: string;
  fileCount: number;
}

export interface HubNote {
  path: string;
  title: string;
  inDegree: number;
  outDegree: number;
  degree: number;
}

export interface NamingPattern {
  pattern: string;
  count: number;
  example: string;
}

export interface TagFrequency {
  tag: string;
  count: number;
}

export interface FrontmatterKeyFrequency {
  key: string;
  count: number;
}

export interface VaultStats {
  scopeLabel: string;
  totalFiles: number;
  totalFolders: number;
  folderTree: FolderTreeLine[];
  hubs: HubNote[];
  orphanCount: number;
  orphanSample: string[];
  tagFrequency: TagFrequency[];
  frontmatterKeys: FrontmatterKeyFrequency[];
  namingPatterns: NamingPattern[];
}

/**
 * Collect every markdown file under `root` (or the whole vault when root is
 * undefined). `root` restricted analysis is used for the folder context-menu
 * command.
 */
function collectMarkdownFiles(app: App, root?: TFolder): TFile[] {
  const all = app.vault.getMarkdownFiles();
  if (!root) return all;
  const prefix = root.path === "/" ? "" : root.path + "/";
  return all.filter((f) => f.path.startsWith(prefix));
}

/** Build an indented folder tree limited to folders that contain the given files (or their ancestors). */
function buildFolderTree(root: TFolder, files: TFile[]): FolderTreeLine[] {
  const direct = new Map<string, number>();
  const hasDescendant = new Set<string>();
  for (const f of files) {
    const folderPath = f.parent ? f.parent.path : "/";
    direct.set(folderPath, (direct.get(folderPath) ?? 0) + 1);
    // Mark every ancestor folder as containing a descendant markdown file.
    let p = f.parent;
    while (p) {
      hasDescendant.add(p.path);
      p = p.parent;
    }
  }

  const lines: FolderTreeLine[] = [];
  const walk = (folder: TFolder, depth: number) => {
    const count = direct.get(folder.path) ?? 0;
    if (folder !== root && count === 0 && !hasDescendant.has(folder.path)) return;
    lines.push({ depth, name: folder.name || folder.path, fileCount: count });
    for (const child of folder.children) {
      if (child instanceof TFolder) walk(child, depth + 1);
    }
  };
  walk(root, 0);
  return lines;
}

/** Rank notes by resolved-link degree (in + out) using metadataCache.resolvedLinks. */
function computeHubs(app: App, files: TFile[], maxHubs: number): { hubs: HubNote[]; orphanCount: number; orphanSample: string[] } {
  const scopePaths = new Set(files.map((f) => f.path));
  const resolvedLinks = app.metadataCache.resolvedLinks; // Record<sourcePath, Record<targetPath, count>>

  const outDegree = new Map<string, number>();
  const inDegree = new Map<string, number>();

  for (const source of Object.keys(resolvedLinks)) {
    if (!scopePaths.has(source)) continue;
    const targets = resolvedLinks[source];
    let out = 0;
    for (const target of Object.keys(targets)) {
      if (!scopePaths.has(target)) continue; // stay within the analysis scope
      out += 1;
      inDegree.set(target, (inDegree.get(target) ?? 0) + 1);
    }
    outDegree.set(source, out);
  }

  const hubs: HubNote[] = files.map((f) => {
    const inD = inDegree.get(f.path) ?? 0;
    const outD = outDegree.get(f.path) ?? 0;
    return {
      path: f.path,
      title: f.basename,
      inDegree: inD,
      outDegree: outD,
      degree: inD + outD,
    };
  });
  hubs.sort((a, b) => b.degree - a.degree);

  const orphans = hubs.filter((h) => h.degree === 0);
  return {
    hubs: hubs.slice(0, maxHubs).filter((h) => h.degree > 0),
    orphanCount: orphans.length,
    orphanSample: orphans.slice(0, 10).map((h) => h.path),
  };
}

/** Count `#tag` usage plus frontmatter `tags:` values, via the metadata cache. */
function computeTagFrequency(app: App, files: TFile[]): TagFrequency[] {
  const counts = new Map<string, number>();
  for (const f of files) {
    const cache = app.metadataCache.getFileCache(f);
    if (!cache) continue;
    const tags = new Set<string>();
    for (const t of cache.tags ?? []) tags.add(t.tag.replace(/^#/, ""));
    const fmTags = cache.frontmatter?.tags;
    if (Array.isArray(fmTags)) {
      for (const t of fmTags) if (typeof t === "string") tags.add(t.replace(/^#/, ""));
    } else if (typeof fmTags === "string") {
      tags.add(fmTags.replace(/^#/, ""));
    }
    for (const t of tags) counts.set(t, (counts.get(t) ?? 0) + 1);
  }
  return [...counts.entries()]
    .map(([tag, count]) => ({ tag, count }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 30);
}

/** Count how often each frontmatter key appears across the scope, to surface shared schemas. */
function computeFrontmatterKeys(app: App, files: TFile[]): FrontmatterKeyFrequency[] {
  const counts = new Map<string, number>();
  for (const f of files) {
    const fm = app.metadataCache.getFileCache(f)?.frontmatter;
    if (!fm) continue;
    for (const key of Object.keys(fm)) {
      if (key === "position") continue;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }
  return [...counts.entries()]
    .map(([key, count]) => ({ key, count }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 20);
}

/** Detect common filename shapes: dated notes, numeric prefixes, all-caps, bracketed, etc. */
function computeNamingPatterns(files: TFile[]): NamingPattern[] {
  const buckets: Record<string, { count: number; example: string }> = {};
  const bump = (key: string, example: string) => {
    if (!buckets[key]) buckets[key] = { count: 0, example };
    buckets[key].count += 1;
  };

  for (const f of files) {
    const name = f.basename;
    if (/^\d{4}-\d{2}-\d{2}/.test(name)) bump("YYYY-MM-DD dated notes", name);
    else if (/^\d{3,}\s*[-–]/.test(name)) bump("Zettelkasten-style ID prefix", name);
    else if (/^\d+[\s._-]/.test(name)) bump("Numeric-prefixed (ordering)", name);
    else if (/^[A-Z0-9 _-]+$/.test(name) && /[A-Z]/.test(name)) bump("ALL CAPS notes", name);
    else if (/^\[\[?.+\]\]?$/.test(name)) bump("Bracketed titles", name);
    else bump("Free-form titles", name);
  }

  return Object.entries(buckets)
    .map(([pattern, v]) => ({ pattern, count: v.count, example: v.example }))
    .sort((a, b) => b.count - a.count);
}

/**
 * Compute all structural stats for a vault or folder scope, without touching the LLM.
 * `excludePath` (the plugin's own report note) is left out so a previous run's map —
 * which wikilinks every hub and orphan — cannot dominate hub ranking or mask orphans.
 */
export function analyzeScope(app: App, root: TFolder | null, maxHubs: number, excludePath?: string): VaultStats {
  const scopeRoot = root ?? (app.vault.getRoot() as TFolder);
  let files = collectMarkdownFiles(app, root ?? undefined);
  if (excludePath) files = files.filter((f) => f.path !== excludePath);
  const folderTree = buildFolderTree(scopeRoot, files);
  const { hubs, orphanCount, orphanSample } = computeHubs(app, files, maxHubs);
  const tagFrequency = computeTagFrequency(app, files);
  const frontmatterKeys = computeFrontmatterKeys(app, files);
  const namingPatterns = computeNamingPatterns(files);

  let totalFolders = 0;
  const countFolders = (folder: TFolder) => {
    for (const child of folder.children) {
      if (child instanceof TFolder) {
        totalFolders += 1;
        countFolders(child);
      }
    }
  };
  countFolders(scopeRoot);

  return {
    scopeLabel: root ? root.path : "/",
    totalFiles: files.length,
    totalFolders,
    folderTree,
    hubs,
    orphanCount,
    orphanSample,
    tagFrequency,
    frontmatterKeys,
    namingPatterns,
  };
}

/** Read up to `maxChars` of a file's content, stripped of frontmatter, for LLM sampling. */
export async function readExcerpt(app: App, file: TFile, maxChars: number): Promise<string> {
  const raw = await app.vault.cachedRead(file);
  const withoutFrontmatter = raw.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, "");
  const trimmed = withoutFrontmatter.trim();
  return trimmed.length > maxChars ? trimmed.slice(0, maxChars) + "…" : trimmed;
}
