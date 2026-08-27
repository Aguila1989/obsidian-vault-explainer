import { describe, it, expect } from "vitest";
import { App, TFile, TFolder } from "obsidian";
import { analyzeScope, readExcerpt } from "../src/analyze";

/**
 * Minimal fake vault builder. TFile/TFolder come from the shared obsidian mock,
 * so `instanceof` checks inside analyze.ts work against the same classes.
 */
interface FakeVault {
  app: App;
  root: TFolder;
  folders: Map<string, TFolder>;
  files: TFile[];
}

interface FakeVaultInput {
  /** file path -> raw content (frontmatter allowed) */
  files: Record<string, string>;
  /** source path -> { target path -> link count } */
  resolvedLinks?: Record<string, Record<string, number>>;
  /** file path -> metadata cache (tags / frontmatter) */
  caches?: Record<string, { tags?: { tag: string }[]; frontmatter?: Record<string, unknown> }>;
  /** extra folders that contain no markdown files */
  emptyFolders?: string[];
}

function makeVault(input: FakeVaultInput): FakeVault {
  const root = new TFolder();
  root.path = "/";
  root.name = "";
  const folders = new Map<string, TFolder>([["/", root]]);

  const ensureFolder = (path: string): TFolder => {
    if (path === "" || path === "/") return root;
    const existing = folders.get(path);
    if (existing) return existing;
    const parts = path.split("/");
    const name = parts.pop() as string;
    const parent = ensureFolder(parts.join("/"));
    const folder = new TFolder();
    folder.path = path;
    folder.name = name;
    folder.parent = parent;
    parent.children.push(folder);
    folders.set(path, folder);
    return folder;
  };

  for (const p of input.emptyFolders ?? []) ensureFolder(p);

  const contents = new Map<string, string>();
  const files: TFile[] = [];
  const byPath = new Map<string, TFile>();
  for (const [path, content] of Object.entries(input.files)) {
    const parts = path.split("/");
    const name = parts.pop() as string;
    const parent = ensureFolder(parts.join("/"));
    const file = new TFile();
    file.path = path;
    file.name = name;
    file.basename = name.replace(/\.md$/, "");
    file.extension = "md";
    file.parent = parent;
    parent.children.push(file);
    files.push(file);
    byPath.set(path, file);
    contents.set(path, content);
  }

  const app = {
    vault: {
      getMarkdownFiles: () => [...files],
      getRoot: () => root,
      getAbstractFileByPath: (p: string) => byPath.get(p) ?? folders.get(p) ?? null,
      cachedRead: async (f: TFile) => {
        const c = contents.get(f.path);
        if (c === undefined) throw new Error("no such file: " + f.path);
        return c;
      },
    },
    metadataCache: {
      resolvedLinks: input.resolvedLinks ?? {},
      getFileCache: (f: TFile) => input.caches?.[f.path] ?? null,
    },
  } as unknown as App;

  return { app, root, folders, files };
}

/** Standard fixture: two linked clusters plus one orphan and one empty folder. */
function standardVault() {
  return makeVault({
    files: {
      "Index.md": "# Index\nLinks everywhere.",
      "Orphan.md": "Nobody links to me.",
      "Projects/Alpha.md": "Alpha content.",
      "Projects/Beta.md": "Beta content.",
      "Archive/Old.md": "Old stuff.",
    },
    resolvedLinks: {
      "Index.md": { "Projects/Alpha.md": 1, "Projects/Beta.md": 1, "Archive/Old.md": 1 },
      "Projects/Alpha.md": { "Index.md": 1 },
      "Projects/Beta.md": { "Projects/Alpha.md": 1 },
    },
    emptyFolders: ["Empty"],
  });
}

describe("analyzeScope – hub ranking by link degree", () => {
  it("ranks hubs by total degree (in + out), descending", () => {
    const { app } = standardVault();
    const stats = analyzeScope(app, null, 12);

    expect(stats.hubs.map((h) => h.path)).toEqual([
      "Index.md", // in 1, out 3 → 4
      "Projects/Alpha.md", // in 2, out 1 → 3
      "Projects/Beta.md", // in 1, out 1 → 2
      "Archive/Old.md", // in 1, out 0 → 1
    ]);
    const index = stats.hubs[0];
    expect(index).toMatchObject({ title: "Index", inDegree: 1, outDegree: 3, degree: 4 });
    const alpha = stats.hubs[1];
    expect(alpha).toMatchObject({ inDegree: 2, outDegree: 1, degree: 3 });
  });

  it("excludes zero-degree notes from hubs and reports them as orphans", () => {
    const { app } = standardVault();
    const stats = analyzeScope(app, null, 12);

    expect(stats.hubs.some((h) => h.path === "Orphan.md")).toBe(false);
    expect(stats.hubs.every((h) => h.degree > 0)).toBe(true);
    expect(stats.orphanCount).toBe(1);
    expect(stats.orphanSample).toEqual(["Orphan.md"]);
  });

  it("caps the hub list at maxHubs", () => {
    const { app } = standardVault();
    const stats = analyzeScope(app, null, 2);
    expect(stats.hubs.map((h) => h.path)).toEqual(["Index.md", "Projects/Alpha.md"]);
  });

  it("caps the orphan sample at 10 while counting all orphans", () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < 14; i++) files[`o${i}.md`] = "orphan";
    const { app } = makeVault({ files });
    const stats = analyzeScope(app, null, 12);
    expect(stats.orphanCount).toBe(14);
    expect(stats.orphanSample).toHaveLength(10);
    expect(stats.hubs).toEqual([]);
  });
});

describe("analyzeScope – folder scoping", () => {
  it("restricts files and link degrees to the scoped folder", () => {
    const { app, folders } = standardVault();
    const projects = folders.get("Projects") as TFolder;
    const stats = analyzeScope(app, projects, 12);

    expect(stats.scopeLabel).toBe("Projects");
    expect(stats.totalFiles).toBe(2);
    // Alpha's link to Index.md (outside the scope) must not count.
    const alpha = stats.hubs.find((h) => h.path === "Projects/Alpha.md");
    expect(alpha).toMatchObject({ inDegree: 1, outDegree: 0, degree: 1 });
    // Beta only links within scope.
    const beta = stats.hubs.find((h) => h.path === "Projects/Beta.md");
    expect(beta).toMatchObject({ inDegree: 0, outDegree: 1, degree: 1 });
    expect(stats.orphanCount).toBe(0);
  });

  it("ignores links from sources outside the scope", () => {
    const { app, folders } = standardVault();
    const archive = folders.get("Archive") as TFolder;
    const stats = analyzeScope(app, archive, 12);
    // Index.md links to Archive/Old.md, but Index.md is outside the scope,
    // so Old.md is an orphan within the Archive scope.
    expect(stats.orphanCount).toBe(1);
    expect(stats.orphanSample).toEqual(["Archive/Old.md"]);
    expect(stats.hubs).toEqual([]);
  });
});

describe("analyzeScope – excludePath (the generated MAP note)", () => {
  function vaultWithMap() {
    return makeVault({
      files: {
        "VAULT MAP.md": "*Generated by Vault Explainer*",
        "Index.md": "# Index",
        "Orphan.md": "alone",
        "Projects/Alpha.md": "alpha",
      },
      resolvedLinks: {
        // A previous run's map wikilinks every hub and orphan.
        "VAULT MAP.md": { "Index.md": 1, "Orphan.md": 1, "Projects/Alpha.md": 1 },
        "Index.md": { "Projects/Alpha.md": 1 },
      },
    });
  }

  it("keeps the map note out of stats: file count, hubs, and orphan masking", () => {
    const { app } = vaultWithMap();
    const stats = analyzeScope(app, null, 12, "VAULT MAP.md");

    expect(stats.totalFiles).toBe(3);
    expect(stats.hubs.some((h) => h.path === "VAULT MAP.md")).toBe(false);
    // Orphan.md is only "linked" from the map note, so it must stay an orphan.
    expect(stats.orphanCount).toBe(1);
    expect(stats.orphanSample).toEqual(["Orphan.md"]);
    // Index degree unaffected by the map's inbound link.
    const index = stats.hubs.find((h) => h.path === "Index.md");
    expect(index).toMatchObject({ inDegree: 0, outDegree: 1, degree: 1 });
  });

  it("without excludePath the map note pollutes hubs and masks orphans", () => {
    const { app } = vaultWithMap();
    const stats = analyzeScope(app, null, 12);

    expect(stats.hubs[0].path).toBe("VAULT MAP.md");
    expect(stats.orphanCount).toBe(0);
  });
});

describe("analyzeScope – folder tree and folder counting", () => {
  it("builds an indented tree with per-folder direct file counts", () => {
    const { app } = standardVault();
    const stats = analyzeScope(app, null, 12);

    const byName = Object.fromEntries(stats.folderTree.map((l) => [l.name, l]));
    expect(byName["/"]).toMatchObject({ depth: 0, fileCount: 2 }); // Index.md + Orphan.md
    expect(byName["Projects"]).toMatchObject({ depth: 1, fileCount: 2 });
    expect(byName["Archive"]).toMatchObject({ depth: 1, fileCount: 1 });
  });

  it("skips folders with no markdown files anywhere below them", () => {
    const { app } = standardVault();
    const stats = analyzeScope(app, null, 12);
    expect(stats.folderTree.some((l) => l.name === "Empty")).toBe(false);
    // ...but totalFolders counts every folder, empty ones included.
    expect(stats.totalFolders).toBe(3);
  });

  it("keeps intermediate folders that only contain files deeper down", () => {
    const { app } = makeVault({
      files: { "Deep/Sub/Note.md": "hi" },
    });
    const stats = analyzeScope(app, null, 12);
    const names = stats.folderTree.map((l) => l.name);
    expect(names).toContain("Deep");
    expect(names).toContain("Sub");
    const deep = stats.folderTree.find((l) => l.name === "Deep");
    expect(deep).toMatchObject({ fileCount: 0 });
    const sub = stats.folderTree.find((l) => l.name === "Sub");
    expect(sub).toMatchObject({ depth: 2, fileCount: 1 });
  });
});

describe("analyzeScope – tag and frontmatter statistics", () => {
  it("merges inline and frontmatter tags, deduped per file, '#' stripped", () => {
    const { app } = makeVault({
      files: { "a.md": "", "b.md": "", "c.md": "" },
      caches: {
        // Inline #project AND frontmatter project → counted once for this file.
        "a.md": { tags: [{ tag: "#project" }], frontmatter: { tags: ["project", "draft"] } },
        // Frontmatter tags as a single string.
        "b.md": { frontmatter: { tags: "project" } },
        // Non-string entries in the tags array are ignored.
        "c.md": { frontmatter: { tags: [42, "draft"] } },
      },
    });
    const stats = analyzeScope(app, null, 12);
    const freq = Object.fromEntries(stats.tagFrequency.map((t) => [t.tag, t.count]));
    expect(freq).toEqual({ project: 2, draft: 2 });
  });

  it("counts frontmatter keys across files and skips the internal 'position' key", () => {
    const { app } = makeVault({
      files: { "a.md": "", "b.md": "" },
      caches: {
        "a.md": { frontmatter: { status: "open", owner: "kevin", position: {} } },
        "b.md": { frontmatter: { status: "done" } },
      },
    });
    const stats = analyzeScope(app, null, 12);
    expect(stats.frontmatterKeys[0]).toEqual({ key: "status", count: 2 });
    expect(stats.frontmatterKeys.some((k) => k.key === "position")).toBe(false);
    expect(stats.frontmatterKeys.some((k) => k.key === "owner")).toBe(true);
  });
});

describe("analyzeScope – filename patterns", () => {
  it("classifies dated, zettel, numeric, all-caps, bracketed, and free-form names", () => {
    const { app } = makeVault({
      files: {
        "2024-01-05 standup.md": "",
        "2024-02-10.md": "",
        "1234 - fleeting idea.md": "",
        "1 introduction.md": "",
        "README.md": "",
        "[draft] plan.md": "",
        "My travel notes.md": "",
      },
    });
    const stats = analyzeScope(app, null, 12);
    const byPattern = Object.fromEntries(stats.namingPatterns.map((p) => [p.pattern, p]));

    expect(byPattern["YYYY-MM-DD dated notes"].count).toBe(2);
    expect(byPattern["Zettelkasten-style ID prefix"]).toMatchObject({ count: 1, example: "1234 - fleeting idea" });
    expect(byPattern["Numeric-prefixed (ordering)"].count).toBe(1);
    expect(byPattern["ALL CAPS notes"].count).toBe(1);
    expect(byPattern["Free-form titles"].count).toBe(2); // "[draft] plan" + "My travel notes"
    // Patterns are sorted by count descending.
    const counts = stats.namingPatterns.map((p) => p.count);
    expect(counts).toEqual([...counts].sort((a, b) => b - a));
  });
});

describe("readExcerpt", () => {
  it("strips leading frontmatter and trims whitespace", async () => {
    const { app, files } = makeVault({
      files: { "note.md": "---\ntitle: Test\ntags: [a]\n---\n\nBody starts here." },
    });
    const excerpt = await readExcerpt(app, files[0], 1000);
    expect(excerpt).toBe("Body starts here.");
  });

  it("handles CRLF frontmatter delimiters", async () => {
    const { app, files } = makeVault({
      files: { "note.md": "---\r\ntitle: Test\r\n---\r\nWindows body." },
    });
    const excerpt = await readExcerpt(app, files[0], 1000);
    expect(excerpt).toBe("Windows body.");
  });

  it("truncates to maxChars and appends an ellipsis", async () => {
    const { app, files } = makeVault({
      files: { "note.md": "abcdefghij" },
    });
    const excerpt = await readExcerpt(app, files[0], 4);
    expect(excerpt).toBe("abcd…");
  });

  it("leaves content without frontmatter intact and does not strip mid-file '---' rules", async () => {
    const { app, files } = makeVault({
      files: { "note.md": "Intro\n\n---\n\nAfter the rule" },
    });
    const excerpt = await readExcerpt(app, files[0], 1000);
    expect(excerpt).toBe("Intro\n\n---\n\nAfter the rule");
  });
});
