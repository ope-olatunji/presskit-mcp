#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import {
  loadPresskit,
  fitTagline,
  fitDescription,
  resolveAssets,
  lint,
  type LoadedPresskit,
} from "./presskit.js";

let kit: LoadedPresskit;
try {
  kit = loadPresskit();
} catch (err) {
  // Fail loudly on stderr (stdout is the MCP channel) so misconfig is obvious.
  console.error(`[presskit-mcp] ${(err as Error).message}`);
  process.exit(1);
}

const json = (value: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }] });

const server = new McpServer({ name: "presskit", version: "1.0.0" });

server.tool(
  "presskit_overview",
  "What this press kit contains: product name, available copy kinds and their lengths, founder sections, asset counts, and voice rules. Call this first to see what you can pull.",
  {},
  async () => {
    const p = kit.data.product;
    const assets = resolveAssets(kit);
    return json({
      source: kit.source,
      product: p.name,
      url: p.url,
      taglines: (p.taglines ?? []).map((t) => ({ text: t, length: [...t].length })),
      description_variants: Object.fromEntries(
        Object.entries(p.descriptions ?? {}).map(([k, v]) => [k, { chars: [...v].length, words: v.trim().split(/\s+/).length }]),
      ),
      has_one_liner: Boolean(p.one_liner),
      categories: p.categories ?? [],
      socials: p.socials ?? {},
      founder_sections: kit.data.founder ? Object.keys(kit.data.founder) : [],
      assets: { logo: Boolean(assets.logo), screenshots: assets.screenshots.length, video: Boolean(assets.video) },
      voice_rules: kit.data.voice?.rules ?? [],
    });
  },
);

server.tool(
  "presskit_copy",
  "Get product copy that fits a length budget. For a directory form with a character or word limit, pass max_chars/max_words and get back the longest variant that fits (or a clean trim if none do). kind: 'tagline' | 'description' | 'one_liner'.",
  {
    kind: z.enum(["tagline", "description", "one_liner"]).describe("Which copy to return."),
    max_chars: z.number().int().positive().optional().describe("Hard character limit (counts code points)."),
    max_words: z.number().int().positive().optional().describe("Hard word limit."),
    variant: z.string().optional().describe("For kind=description: a specific named variant (e.g. 'short'). Omit to auto-pick the best fit."),
  },
  async ({ kind, max_chars, max_words, variant }) => {
    const p = kit.data.product;
    if (kind === "tagline") return json(fitTagline(p.taglines ?? [], max_chars));
    if (kind === "one_liner") {
      const text = p.one_liner;
      if (!text) throw new Error("No one_liner configured under product.one_liner.");
      return json(fitDescription({ one_liner: text }, { variant: "one_liner", maxChars: max_chars, maxWords: max_words }));
    }
    return json(fitDescription(p.descriptions ?? {}, { variant, maxChars: max_chars, maxWords: max_words }));
  },
);

server.tool(
  "presskit_product",
  "Structured product facts for filling a listing: name, url, categories, pricing, socials, video, and all copy variants. Pass fields to narrow the response.",
  {
    fields: z
      .array(z.enum(["name", "url", "taglines", "one_liner", "descriptions", "categories", "pricing", "socials", "video"]))
      .optional()
      .describe("Subset of product fields to return. Omit for everything."),
  },
  async ({ fields }) => {
    const p = kit.data.product;
    const full: Record<string, unknown> = {
      name: p.name,
      url: p.url,
      taglines: p.taglines,
      one_liner: p.one_liner,
      descriptions: p.descriptions,
      categories: p.categories,
      pricing: p.pricing,
      socials: p.socials,
      video: p.video,
    };
    if (!fields?.length) return json(full);
    return json(Object.fromEntries(fields.map((f) => [f, full[f]])));
  },
);

server.tool(
  "presskit_founder",
  "Founder facts for applications and 'about the team' fields: bio, location, links, projects, work history, and reusable story answers. Pass a section to narrow it.",
  {
    section: z.enum(["bio", "location", "links", "projects", "work_history", "story"]).optional().describe("A single founder section. Omit for everything."),
  },
  async ({ section }) => {
    const f = kit.data.founder;
    if (!f) throw new Error("No founder configured in this press kit.");
    if (!section) return json(f);
    return json({ [section]: (f as Record<string, unknown>)[section] });
  },
);

server.tool(
  "presskit_assets",
  "Absolute, ready-to-upload paths for the logo and screenshots, plus the demo video URL. Use this when a form asks you to upload an image so you don't have to hunt for the file.",
  {
    kind: z.enum(["logo", "screenshots", "video", "all"]).optional().describe("Which asset(s). Defaults to all."),
  },
  async ({ kind = "all" }) => {
    const a = resolveAssets(kit);
    if (kind === "logo") return json({ logo: a.logo });
    if (kind === "screenshots") return json({ screenshots: a.screenshots });
    if (kind === "video") return json({ video: a.video });
    return json(a);
  },
);

server.tool(
  "presskit_lint",
  "Check a draft against the kit's voice rules before you submit it. Flags forbidden substrings (e.g. an em dash that reads as AI-written) and, if configured, emoji. Returns the rules plus any issues found.",
  {
    text: z.string().describe("The draft copy to check."),
  },
  async ({ text }) => {
    const issues = lint(text, kit.data.voice);
    return json({ ok: issues.length === 0, rules: kit.data.voice?.rules ?? [], issues });
  },
);

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error(`[presskit-mcp] serving "${kit.data.product.name}" from ${kit.source}`);
}

main().catch((err) => {
  console.error(`[presskit-mcp] fatal: ${(err as Error).message}`);
  process.exit(1);
});
