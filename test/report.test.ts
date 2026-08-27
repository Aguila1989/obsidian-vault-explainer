import { describe, it, expect, vi } from "vitest";
import { App, TFile } from "obsidian";
import { VaultStats } from "../src/analyze";
import { ChatMessage, LlmClient } from "../src/llm";
import { explainScope, renderReportMarkdown, VaultExplanation } from "../src/report";

function makeStats(overrides: Partial<VaultStats> = {}): VaultStats {
  return {
    scopeLabel: "/",
    totalFiles: 3,
    totalFolders: 1,
    folderTree: [
      { depth: 0, name: "/", fileCount: 2 },
      { depth: 1, name: "Projects", fileCount: 1 },
    ],
    hubs: [
      { path: "Index.md", title: "Index", inDegree: 2, outDegree: 3, degree: 5 },
      { path: "Projects/Alpha.md", title: "Alpha", inDegree: 1, outDegree: 0, degree: 1 },
    ],
    orphanCount: 1,
    orphanSample: ["Orphan.md"],
    tagFrequency: [{ tag: "project", count: 2 }],
    frontmatterKeys: [{ key: "status", count: 2 }],
    namingPatterns: [{ pattern: "Free-form titles", count: 3, example: "Index" }],
    ...overrides,
  };
}

/** App stub exposing only what explainScope touches (excerpt sampling). */
function makeApp(contents: Record<string, string>): App {
  const byPath = new Map<string, TFile>();
  for (const path of Object.keys(contents)) {
    const f = new TFile();
    f.path = path;
    f.basename = path.replace(/\.md$/, "").split("/").pop() as string;
    byPath.set(path, f);
  }
  return {
    vault: {
      getAbstractFileByPath: (p: string) => byPath.get(p) ?? null,
      cachedRead: async (f: TFile) => {
        const c = contents[f.path];
        if (c === undefined) throw new Error("unreadable");
        return c;
      },
    },
  } as unknown as App;
}

function fakeLlm(response: unknown): { llm: LlmClient; chatJson: ReturnType<typeof vi.fn> } {
  const chatJson = vi.fn(async () => response);
  return { llm: { chatJson } as unknown as LlmClient, chatJson };
}

describe("explainScope – LLM response normalization", () => {
  const app = makeApp({ "Index.md": "Index body", "Projects/Alpha.md": "Alpha body" });

  it("passes well-shaped responses through unchanged", async () => {
    const shaped: VaultExplanation = {
      overview: "A small vault.",
      conventions: ["kebab-case filenames"],
      keyHubs: [{ path: "Index.md", why: "entry point" }],
      suggestedReadingOrder: [{ path: "Index.md", reason: "start here" }],
      gaps: ["no daily notes"],
    };
    const { llm } = fakeLlm(shaped);
    const result = await explainScope(app, llm, makeStats(), 400);
    expect(result).toEqual(shaped);
  });

  it("filters keyHubs entries that are strings or missing a path", async () => {
    const { llm } = fakeLlm({
      overview: "ok",
      keyHubs: [
        "Index.md", // plain string instead of object → dropped
        { path: "Index.md", why: "hub" },
        { why: "no path" }, // missing path → dropped
        { path: 42, why: "numeric path" }, // non-string path → dropped
        null,
        { path: "Projects/Alpha.md" }, // missing why → kept with empty why
      ],
    });
    const result = await explainScope(app, llm, makeStats(), 400);
    expect(result.keyHubs).toEqual([
      { path: "Index.md", why: "hub" },
      { path: "Projects/Alpha.md", why: "" },
    ]);
  });

  it("filters suggestedReadingOrder the same way and defaults reason to empty string", async () => {
    const { llm } = fakeLlm({
      suggestedReadingOrder: [
        { path: "Index.md", reason: "first" },
        "Projects/Alpha.md",
        { reason: "lost" },
        { path: "Projects/Alpha.md", reason: 7 },
      ],
    });
    const result = await explainScope(app, llm, makeStats(), 400);
    expect(result.suggestedReadingOrder).toEqual([
      { path: "Index.md", reason: "first" },
      { path: "Projects/Alpha.md", reason: "" },
    ]);
  });

  it("coerces missing or mis-typed top-level fields to safe defaults", async () => {
    const { llm } = fakeLlm({
      overview: 12, // not a string
      conventions: "use tags", // not an array
      keyHubs: { path: "Index.md" }, // not an array
      gaps: ["real gap", 5, null, "another"],
      // suggestedReadingOrder missing entirely
    });
    const result = await explainScope(app, llm, makeStats(), 400);
    expect(result.overview).toBe("");
    expect(result.conventions).toEqual([]);
    expect(result.keyHubs).toEqual([]);
    expect(result.suggestedReadingOrder).toEqual([]);
    expect(result.gaps).toEqual(["real gap", "another"]);
  });

  it("handles a completely empty JSON object from the LLM", async () => {
    const { llm } = fakeLlm({});
    const result = await explainScope(app, llm, makeStats(), 400);
    expect(result).toEqual({
      overview: "",
      conventions: [],
      keyHubs: [],
      suggestedReadingOrder: [],
      gaps: [],
    });
  });
});

describe("explainScope – prompt construction and excerpt sampling", () => {
  it("sends the structural digest and hub excerpts in the user message", async () => {
    const app = makeApp({ "Index.md": "Index body text", "Projects/Alpha.md": "Alpha body text" });
    const { llm, chatJson } = fakeLlm({});
    await explainScope(app, llm, makeStats(), 400);

    const messages = chatJson.mock.calls[0][0] as ChatMessage[];
    expect(messages[0].role).toBe("system");
    const user = messages[1];
    expect(user.role).toBe("user");
    expect(user.content).toContain("Scope: /");
    expect(user.content).toContain("Index.md — in:2 out:3");
    expect(user.content).toContain("Index body text");
    expect(user.content).toContain("Alpha body text");
    expect(user.content).toContain("Orphan.md");
    expect(user.content).toContain("#project (2)");
  });

  it("skips hubs whose file is missing or unreadable instead of failing", async () => {
    // Only Index.md resolves; Alpha is missing from the vault.
    const app = makeApp({ "Index.md": "Index body text" });
    const { llm, chatJson } = fakeLlm({});
    await expect(explainScope(app, llm, makeStats(), 400)).resolves.toBeTruthy();

    const user = (chatJson.mock.calls[0][0] as ChatMessage[])[1];
    expect(user.content).toContain("Index body text");
    expect(user.content).not.toContain("Alpha body");
  });

  it("notes when no hub excerpts are readable", async () => {
    const app = makeApp({});
    const { llm, chatJson } = fakeLlm({});
    await explainScope(app, llm, makeStats(), 400);
    const user = (chatJson.mock.calls[0][0] as ChatMessage[])[1];
    expect(user.content).toContain("(no readable hub notes)");
  });
});

describe("renderReportMarkdown", () => {
  const fullExplanation: VaultExplanation = {
    overview: "A tidy little vault.",
    conventions: ["dated filenames"],
    keyHubs: [{ path: "Index.md", why: "the entry point" }],
    suggestedReadingOrder: [
      { path: "Index.md", reason: "start" },
      { path: "Projects/Alpha.md", reason: "then this" },
    ],
    gaps: ["orphans need linking"],
  };

  it("titles the report 'Vault Map' for the root scope", () => {
    const md = renderReportMarkdown(makeStats(), fullExplanation);
    expect(md).toContain("# Vault Map");
    expect(md).toContain("Generated by Vault Explainer");
  });

  it("titles a folder-scoped report after the last path segment", () => {
    const md = renderReportMarkdown(makeStats({ scopeLabel: "work/Projects" }), fullExplanation);
    expect(md).toContain("# Projects Map");
    expect(md).toContain("`work/Projects`");
  });

  it("renders hubs, reading order, and orphans as wikilinks without .md extensions", () => {
    const md = renderReportMarkdown(makeStats(), fullExplanation);
    expect(md).toContain("- [[Index]] — the entry point");
    expect(md).toContain("1. [[Index]] — start");
    expect(md).toContain("2. [[Projects/Alpha]] — then this");
    expect(md).toContain("- [[Orphan]]");
    expect(md).not.toContain("[[Index.md]]");
  });

  it("includes structure stats and the folder tree code block", () => {
    const md = renderReportMarkdown(makeStats(), fullExplanation);
    expect(md).toContain("- **Files:** 3");
    expect(md).toContain("- **Orphan notes (no resolved links):** 1");
    expect(md).toContain("- **Top tags:** #project");
    expect(md).toContain("  Projects/ (1)");
  });

  it("omits empty sections and falls back on a placeholder overview", () => {
    const empty: VaultExplanation = {
      overview: "",
      conventions: [],
      keyHubs: [],
      suggestedReadingOrder: [],
      gaps: [],
    };
    const md = renderReportMarkdown(makeStats({ orphanSample: [] }), empty);
    expect(md).toContain("_No overview generated._");
    expect(md).not.toContain("## Conventions");
    expect(md).not.toContain("## Key hubs");
    expect(md).not.toContain("## Suggested reading order");
    expect(md).not.toContain("## Gaps and rough edges");
    expect(md).not.toContain("## Orphan notes (sample)");
  });
});
