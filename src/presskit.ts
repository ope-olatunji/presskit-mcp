import { readFileSync, existsSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));

/** Shape of a presskit.json. Everything except `product.name` is optional, so a
 *  kit can be as thin or as complete as you like. */
export interface Presskit {
  product: {
    name: string;
    url?: string;
    /** Taglines of varied length. `copy` returns the longest one that fits a limit. */
    taglines?: string[];
    one_liner?: string;
    /** Named description variants, e.g. { short, medium, long }. */
    descriptions?: Record<string, string>;
    categories?: string[];
    pricing?: string;
    socials?: Record<string, string>;
    video?: string;
    /** Asset paths are resolved relative to the presskit file's directory. */
    assets?: { logo?: string; screenshots?: string[]; [k: string]: unknown };
  };
  founder?: {
    name?: string;
    bio?: string;
    location?: string;
    links?: Record<string, string>;
    projects?: { name: string; url?: string; description?: string }[];
    work_history?: { company: string; title: string; dates?: string; description?: string }[];
    /** Reusable answers, e.g. { hacked_system, most_impressive, why_this_idea }. */
    story?: Record<string, string>;
  };
  voice?: {
    /** Human-readable style rules (returned to the agent verbatim). */
    rules?: string[];
    /** Substrings that must never appear in copy (e.g. an em dash). `lint` flags them. */
    avoid?: string[];
    /** If true, `lint` also flags emoji. */
    no_emoji?: boolean;
  };
}

export interface LoadedPresskit {
  data: Presskit;
  /** Directory the kit was loaded from — assets resolve against this. */
  baseDir: string;
  /** Absolute path of the file that was loaded. */
  source: string;
}

/** Resolve which presskit file to load, in priority order:
 *  1. PRESSKIT_CONFIG env var
 *  2. ./presskit.json in the current working directory
 *  3. the bundled presskit.example.json (so the server always boots) */
export function loadPresskit(explicit?: string): LoadedPresskit {
  const candidates = [
    explicit,
    process.env.PRESSKIT_CONFIG,
    resolve(process.cwd(), "presskit.json"),
    resolve(__dirname, "..", "presskit.example.json"),
  ].filter((c): c is string => Boolean(c));

  for (const candidate of candidates) {
    const path = isAbsolute(candidate) ? candidate : resolve(process.cwd(), candidate);
    if (!existsSync(path)) continue;
    let parsed: Presskit;
    try {
      parsed = JSON.parse(readFileSync(path, "utf8")) as Presskit;
    } catch (err) {
      throw new Error(`presskit file ${path} is not valid JSON: ${(err as Error).message}`);
    }
    if (!parsed.product?.name) {
      throw new Error(`presskit file ${path} is missing required field "product.name"`);
    }
    return { data: parsed, baseDir: dirname(path), source: path };
  }
  throw new Error(
    "No presskit file found. Set PRESSKIT_CONFIG, add a presskit.json to your working directory, " +
      "or copy presskit.example.json.",
  );
}

export interface CopyResult {
  text: string;
  length: number;
  words: number;
  fits: boolean;
  note?: string;
}

const charLen = (s: string) => [...s].length; // count code points, not UTF-16 units
const wordLen = (s: string) => (s.trim() ? s.trim().split(/\s+/).length : 0);

/** Trim text to a character budget at the nearest clean boundary (sentence, else word). */
function trimToChars(text: string, maxChars: number): string {
  if (charLen(text) <= maxChars) return text;
  const slice = [...text].slice(0, maxChars).join("");
  const sentenceEnd = Math.max(slice.lastIndexOf(". "), slice.lastIndexOf("! "), slice.lastIndexOf("? "));
  if (sentenceEnd > maxChars * 0.5) return slice.slice(0, sentenceEnd + 1).trim();
  const lastSpace = slice.lastIndexOf(" ");
  const cut = lastSpace > maxChars * 0.4 ? slice.slice(0, lastSpace) : slice;
  return cut.replace(/[\s,;:.\-]+$/u, "") + "…";
}

function trimToWords(text: string, maxWords: number): string {
  const words = text.trim().split(/\s+/);
  if (words.length <= maxWords) return text;
  return words.slice(0, maxWords).join(" ").replace(/[\s,;:.\-]+$/u, "") + "…";
}

function result(text: string, maxChars?: number, maxWords?: number, note?: string): CopyResult {
  return {
    text,
    length: charLen(text),
    words: wordLen(text),
    fits: (maxChars == null || charLen(text) <= maxChars) && (maxWords == null || wordLen(text) <= maxWords),
    note,
  };
}

/** Pick the best tagline within a character budget: the longest one that fits
 *  (longer reads as more descriptive), or a clean trim of the shortest if none fit. */
export function fitTagline(taglines: string[], maxChars?: number): CopyResult {
  if (!taglines.length) throw new Error('No taglines configured under product.taglines.');
  if (maxChars == null) return result(taglines[0], undefined, undefined, "no limit; returned the primary tagline");
  const fitting = taglines.filter((t) => charLen(t) <= maxChars).sort((a, b) => charLen(b) - charLen(a));
  if (fitting.length) return result(fitting[0], maxChars);
  const shortest = [...taglines].sort((a, b) => charLen(a) - charLen(b))[0];
  const trimmed = trimToChars(shortest, maxChars);
  return result(trimmed, maxChars, undefined, `no tagline fit ${maxChars} chars; trimmed the shortest (${charLen(shortest)} chars)`);
}

/** Pick / fit a description to a char or word budget. With named variants, choose
 *  the longest that fits; otherwise trim the closest one to the boundary. */
export function fitDescription(
  descriptions: Record<string, string>,
  opts: { variant?: string; maxChars?: number; maxWords?: number },
): CopyResult {
  const entries = Object.entries(descriptions);
  if (!entries.length) throw new Error("No descriptions configured under product.descriptions.");
  const { variant, maxChars, maxWords } = opts;

  if (variant) {
    const text = descriptions[variant];
    if (text == null) throw new Error(`No description variant "${variant}". Available: ${Object.keys(descriptions).join(", ")}`);
    return fitOne(text, maxChars, maxWords);
  }
  if (maxChars == null && maxWords == null) {
    // default to the longest variant when no budget is given
    const longest = entries.sort((a, b) => charLen(b[1]) - charLen(a[1]))[0];
    return result(longest[1], undefined, undefined, `returned the "${longest[0]}" variant`);
  }
  // choose the longest variant that already fits both budgets, else trim the best candidate
  const fitsBudget = (t: string) =>
    (maxChars == null || charLen(t) <= maxChars) && (maxWords == null || wordLen(t) <= maxWords);
  const fitting = entries.filter(([, t]) => fitsBudget(t)).sort((a, b) => charLen(b[1]) - charLen(a[1]));
  if (fitting.length) return result(fitting[0][1], maxChars, maxWords, `used the "${fitting[0][0]}" variant`);
  // none fit: trim the shortest variant down to budget
  const shortest = entries.sort((a, b) => charLen(a[1]) - charLen(b[1]))[0];
  return { ...fitOne(shortest[1], maxChars, maxWords), note: `no variant fit; trimmed the "${shortest[0]}" variant` };
}

function fitOne(text: string, maxChars?: number, maxWords?: number): CopyResult {
  let out = text;
  if (maxWords != null) out = trimToWords(out, maxWords);
  if (maxChars != null) out = trimToChars(out, maxChars);
  return result(out, maxChars, maxWords);
}

/** Resolve asset paths to absolute paths so an agent uploading files knows where they are. */
export function resolveAssets(kit: LoadedPresskit): { logo?: string; screenshots: string[]; video?: string; extra: Record<string, unknown> } {
  const a = kit.data.product.assets ?? {};
  const abs = (p?: string) => (p ? (isAbsolute(p) ? p : resolve(kit.baseDir, p)) : undefined);
  const { logo, screenshots, ...extra } = a;
  return {
    logo: abs(logo),
    screenshots: (Array.isArray(screenshots) ? screenshots : []).map((s) => abs(s)!).filter(Boolean),
    video: kit.data.product.video,
    extra,
  };
}

export interface LintIssue {
  rule: string;
  match: string;
  index: number;
}

const EMOJI_RE = /\p{Extended_Pictographic}/u;

/** Check a draft against the kit's voice rules: forbidden substrings + optional emoji ban. */
export function lint(text: string, voice?: Presskit["voice"]): LintIssue[] {
  const issues: LintIssue[] = [];
  for (const bad of voice?.avoid ?? []) {
    let i = text.indexOf(bad);
    while (i !== -1) {
      issues.push({ rule: `avoid "${bad}"`, match: bad, index: i });
      i = text.indexOf(bad, i + bad.length);
    }
  }
  if (voice?.no_emoji) {
    for (const ch of text) {
      if (EMOJI_RE.test(ch)) issues.push({ rule: "no emoji", match: ch, index: text.indexOf(ch) });
    }
  }
  return issues;
}
