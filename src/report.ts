import { App, TFile } from "obsidian";
import { HubNote, VaultStats, readExcerpt } from "./analyze";
import { ChatMessage, LlmClient } from "./llm";

export interface HubWhy {
  path: string;
  why: string;
}

export interface ReadingStep {
  path: string;
  reason: string;
}

/** Shape requested from the LLM via chatJson. */
export interface VaultExplanation {
  overview: string;
  conventions: string[];
  keyHubs: HubWhy[];
  suggestedReadingOrder: ReadingStep[];
  gaps: string[];
}

/** Render the pre-LLM structural stats into a compact text digest for the prompt. */
function renderDigest(stats: VaultStats): string {
  const lines: string[] = [];
  lines.push(`Scope: ${stats.scopeLabel}`);
  lines.push(`Files: ${stats.totalFiles}, Folders: ${stats.totalFolders}, Orphan notes: ${stats.orphanCount}`);

  lines.push("\nFolder tree:");
  for (const line of stats.folderTree.slice(0, 80)) {
    lines.push(`${"  ".repeat(line.depth)}- ${line.name} (${line.fileCount} notes)`);
  }

  lines.push("\nTop hub notes (by link degree):");
  for (const h of stats.hubs) {
    lines.push(`- ${h.path} — in:${h.inDegree} out:${h.outDegree}`);
  }

  if (stats.tagFrequency.length > 0) {
    lines.push("\nMost common tags:");
    for (const t of stats.tagFrequency.slice(0, 15)) lines.push(`- #${t.tag} (${t.count})`);
  }

  if (stats.frontmatterKeys.length > 0) {
    lines.push("\nCommon frontmatter keys:");
    for (const k of stats.frontmatterKeys.slice(0, 15)) lines.push(`- ${k.key} (${k.count})`);
  }

  if (stats.namingPatterns.length > 0) {
    lines.push("\nFilename patterns:");
    for (const p of stats.namingPatterns) lines.push(`- ${p.pattern}: ${p.count} (e.g. "${p.example}")`);
  }

  if (stats.orphanSample.length > 0) {
    lines.push("\nSample orphan notes (no resolved links in or out):");
    for (const o of stats.orphanSample) lines.push(`- ${o}`);
  }

  return lines.join("\n");
}

/** Fetch short excerpts for the top hub notes, capped to keep the prompt small. */
async function sampleHubExcerpts(
  app: App,
  hubs: HubNote[],
  maxChars: number
): Promise<{ path: string; title: string; excerpt: string }[]> {
  const out: { path: string; title: string; excerpt: string }[] = [];
  for (const hub of hubs) {
    const file = app.vault.getAbstractFileByPath(hub.path);
    if (!(file instanceof TFile)) continue;
    try {
      const excerpt = await readExcerpt(app, file, maxChars);
      out.push({ path: hub.path, title: hub.title, excerpt });
    } catch {
      // Unreadable file (e.g. binary masquerading as .md); skip it silently.
    }
  }
  return out;
}

/** Ask the LLM to turn structural stats + hub excerpts into a narrative explanation. */
export async function explainScope(
  app: App,
  llm: LlmClient,
  stats: VaultStats,
  maxExcerptChars: number
): Promise<VaultExplanation> {
  const digest = renderDigest(stats);
  const samples = await sampleHubExcerpts(app, stats.hubs, maxExcerptChars);

  const sampleText = samples
    .map((s) => `### ${s.title} (${s.path})\n${s.excerpt}`)
    .join("\n\n");

  const messages: ChatMessage[] = [
    {
      role: "system",
      content:
        "You are helping someone who just inherited an unfamiliar Obsidian vault or folder understand it quickly. " +
        "You are given structural statistics computed without an LLM (file/folder counts, link-degree hub ranking, " +
        "tag and frontmatter frequency, filename patterns) plus excerpts from the top hub notes. " +
        "Respond ONLY with a JSON object matching this TypeScript type, no prose outside the JSON:\n" +
        "{ overview: string; conventions: string[]; keyHubs: { path: string; why: string }[]; " +
        "suggestedReadingOrder: { path: string; reason: string }[]; gaps: string[] }\n" +
        "overview: 2-4 sentences on what this vault/folder is for and how it's organized. " +
        "conventions: naming/tagging/frontmatter/structural conventions you can infer, as short bullet strings. " +
        "keyHubs: pick from the given hub notes only, path must match exactly, why explains its role. " +
        "suggestedReadingOrder: 5-10 notes (paths must match given hubs) in the order a newcomer should read them, with a one-line reason each. " +
        "gaps: things that look missing, inconsistent, or orphaned (e.g. large orphan count, folders with no index note).",
    },
    {
      role: "user",
      content: `Structural digest:\n${digest}\n\nHub note excerpts:\n${sampleText || "(no readable hub notes)"}`,
    },
  ];

  const raw = await llm.chatJson<Partial<VaultExplanation>>(messages, { temperature: 0.2 });
  // The LLM may return valid JSON that omits fields or mis-shapes array items
  // (e.g. keyHubs as plain strings); normalize so rendering never crashes.
  const strings = (v: unknown): string[] =>
    Array.isArray(v) ? v.filter((s): s is string => typeof s === "string") : [];
  return {
    overview: typeof raw.overview === "string" ? raw.overview : "",
    conventions: strings(raw.conventions),
    keyHubs: Array.isArray(raw.keyHubs)
      ? raw.keyHubs
          .filter((h) => !!h && typeof h.path === "string")
          .map((h) => ({ path: h.path, why: typeof h.why === "string" ? h.why : "" }))
      : [],
    suggestedReadingOrder: Array.isArray(raw.suggestedReadingOrder)
      ? raw.suggestedReadingOrder
          .filter((s) => !!s && typeof s.path === "string")
          .map((s) => ({ path: s.path, reason: typeof s.reason === "string" ? s.reason : "" }))
      : [],
    gaps: strings(raw.gaps),
  };
}

/** Render the final map note combining structural stats and the LLM explanation. */
export function renderReportMarkdown(stats: VaultStats, explanation: VaultExplanation): string {
  const lines: string[] = [];
  const title = stats.scopeLabel === "/" ? "Vault Map" : `${stats.scopeLabel.split("/").pop()} Map`;

  lines.push(`# ${title}`, "");
  lines.push(`*Generated by Vault Explainer for scope: \`${stats.scopeLabel}\`*`, "");

  lines.push("## Overview", "", explanation.overview || "_No overview generated._", "");

  lines.push("## Structure summary", "");
  lines.push(`- **Files:** ${stats.totalFiles}`);
  lines.push(`- **Folders:** ${stats.totalFolders}`);
  lines.push(`- **Orphan notes (no resolved links):** ${stats.orphanCount}`);
  if (stats.tagFrequency.length > 0) {
    const top = stats.tagFrequency.slice(0, 8).map((t) => `#${t.tag}`).join(", ");
    lines.push(`- **Top tags:** ${top}`);
  }
  if (stats.frontmatterKeys.length > 0) {
    const top = stats.frontmatterKeys.slice(0, 8).map((k) => k.key).join(", ");
    lines.push(`- **Common frontmatter keys:** ${top}`);
  }
  lines.push("");

  lines.push("### Folder tree", "", "```");
  for (const line of stats.folderTree.slice(0, 120)) {
    lines.push(`${"  ".repeat(line.depth)}${line.name}/ (${line.fileCount})`);
  }
  lines.push("```", "");

  if (explanation.conventions.length > 0) {
    lines.push("## Conventions", "");
    for (const c of explanation.conventions) lines.push(`- ${c}`);
    lines.push("");
  }

  if (explanation.keyHubs.length > 0) {
    lines.push("## Key hubs", "");
    for (const h of explanation.keyHubs) {
      lines.push(`- [[${stripExtension(h.path)}]] — ${h.why}`);
    }
    lines.push("");
  }

  if (explanation.suggestedReadingOrder.length > 0) {
    lines.push("## Suggested reading order", "");
    explanation.suggestedReadingOrder.forEach((step, i) => {
      lines.push(`${i + 1}. [[${stripExtension(step.path)}]] — ${step.reason}`);
    });
    lines.push("");
  }

  if (explanation.gaps.length > 0) {
    lines.push("## Gaps and rough edges", "");
    for (const g of explanation.gaps) lines.push(`- ${g}`);
    lines.push("");
  }

  if (stats.orphanSample.length > 0) {
    lines.push("## Orphan notes (sample)", "");
    for (const o of stats.orphanSample) lines.push(`- [[${stripExtension(o)}]]`);
    lines.push("");
  }

  return lines.join("\n");
}

function stripExtension(path: string): string {
  return path.replace(/\.md$/i, "");
}
