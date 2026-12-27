// ─────────────────────────────────────────────────────────────────────────────
// Markdown preprocessing + render pipeline.
//
// Everything involved in turning a note's raw markdown text into clean,
// paginator-ready HTML: text-level prep (line-ending normalisation,
// frontmatter stripping, manual page-break splitting, RTL detection),
// then handing sections off to Obsidian's MarkdownRenderer and waiting out
// its async post-processors (Mermaid, MathJax) before cleaning up the result.
// ─────────────────────────────────────────────────────────────────────────────

import { App, Component, MarkdownRenderer, finishRenderMath } from "obsidian";
import { waitForMathJaxStylesheetStable } from "./css-builder";
import type { TextAlign } from "./settings";

// ─── Markdown text helpers ─────────────────────────────────────────────────────

/** Normalises line endings to LF so the rest of the pipeline never sees CRLF or CR. */
export function normalizeMarkdown(raw: string): string {
  return raw.replace(/\r\n|\r/g, "\n");
}

// Opening YAML frontmatter block, up to and including its closing delimiter
// and the newline that follows it. Input must be LF-normalised.
const FRONTMATTER_BLOCK = /^---[ \t]*\n([\s\S]*?)\n---[ \t]*(?:\n|$)/;

/** Strips an opening YAML frontmatter block (--- … ---). Input must be LF-normalised. */
export function stripFrontmatter(md: string): string {
  return md.replace(FRONTMATTER_BLOCK, "");
}

/**
 * Turns an opening YAML frontmatter block (--- … ---) into a fenced `yaml`
 * code block. Input must be LF-normalised. Returns the input unchanged when
 * there is no block.
 *
 * Obsidian's MarkdownRenderer does render frontmatter — as a `.frontmatter`
 * `<pre>` — but one of its own post-processors hides that element, so passing
 * the raw block through makes it disappear. Re-fencing it as ordinary code
 * keeps the contents visible, both in the preview and in the PDF.
 *
 * The fence must be longer than any backtick run that starts a line in the
 * body, or that line would close the block early.
 */
export function frontmatterAsCodeBlock(md: string): string {
  const match = FRONTMATTER_BLOCK.exec(md);
  if (!match) return md;

  let longestRun = 0;
  for (const line of match[1].split("\n")) {
    const run = /^ {0,3}(`{3,})/.exec(line)?.[1].length ?? 0;
    longestRun = Math.max(longestRun, run);
  }
  const fence = "`".repeat(Math.max(3, longestRun + 1));

  return `${fence}yaml\n${match[1]}\n${fence}\n${md.slice(match[0].length)}`;
}

export interface MarkdownSection {
  content: string;
  orientation: "portrait" | "landscape";
}

const PAGE_BREAK_RE = /^[ \t]*\/{3}(?:[ \t]+(landscape|portrait))?[ \t]*$/i;

/** Inserts `///` before H1/H2 headings, skipping headings inside fenced code
 *  blocks and the very first line of the document. */
export function insertAutoBreaks(
  md: string,
  breakH1: boolean,
  breakH2: boolean,
): string {
  if (!breakH1 && !breakH2) return md;

  const lines = md.split("\n");
  const out: string[] = [];
  let inFence = false;
  let fenceMarker = "";

  for (const line of lines) {
    if (!inFence) {
      const open = line.match(/^(`{3,}|~{3,})/);
      if (open) {
        inFence     = true;
        fenceMarker = open[1];
      } else if (out.length > 0) {
        if      (breakH1 && /^# /.test(line))  out.push("///");
        else if (breakH2 && /^## /.test(line)) out.push("///");
      }
    } else {
      // Close fence: same character, at least as long.
      const close = line.match(/^(`{3,}|~{3,})\s*$/);
      if (
        close &&
        close[1][0] === fenceMarker[0] &&
        close[1].length >= fenceMarker.length
      ) {
        inFence     = false;
        fenceMarker = "";
      }
    }
    out.push(line);
  }

  return out.join("\n");
}

/** Splits on `///` manual page-break markers, trimming and dropping empty sections. */
export function splitMarkdownSections(
  md: string,
  defaultOrientation: "portrait" | "landscape" = "portrait",
): MarkdownSection[] {
  const lines = md.replace(/\r\n|\r/g, "\n").split("\n");
  const sections: MarkdownSection[] = [];
  let currentLines: string[] = [];
  let activeOrientation: "portrait" | "landscape" = defaultOrientation;

  for (const line of lines) {
    const match = line.match(PAGE_BREAK_RE);
    if (match) {
      const content = currentLines.join("\n").trim();
      if (content) {
        sections.push({ content, orientation: activeOrientation });
      }
      currentLines = [];

      const keyword = match[1]?.toLowerCase();
      if (keyword === "landscape" || keyword === "portrait") {
        activeOrientation = keyword;
      }
    } else {
      currentLines.push(line);
    }
  }

  const content = currentLines.join("\n").trim();
  if (content) {
    sections.push({ content, orientation: activeOrientation });
  }

  return sections;
}

// `[^label]: text` — a footnote definition opener, up to three leading spaces.
const FOOTNOTE_DEF_RE = /^ {0,3}\[\^([^\]\n]+)\]:/;
// `[^label]` — a footnote reference anywhere in a line.
const FOOTNOTE_REF_RE = /\[\^([^\]\n]+)\]/g;

interface FootnoteScan {
  /** Each definition's full source block and the labels it cites, keyed by
   *  label, first one winning. */
  definitions: Map<string, { block: string; refs: Set<string> }>;
  /** Labels referenced anywhere in the section, definitions included. */
  references: Set<string>;
}

/**
 * Collects a section's footnote definitions (opener plus continuation lines)
 * and the labels it references. Fenced code is skipped: a `[^1]` inside a
 * code block is literal text.
 *
 * A definition continues over following non-blank lines (CommonMark's lazy
 * continuation) and, after blank lines, over lines indented by four spaces or
 * a tab. It ends at the next definition, at an unindented line after a blank,
 * or at a fence.
 */
function scanFootnotes(md: string): FootnoteScan {
  const definitions = new Map<string, { block: string; refs: Set<string> }>();
  const references = new Set<string>();
  let inFence = false;
  let fenceMarker = "";
  let current: { label: string; lines: string[]; refs: Set<string> } | null = null;
  let pendingBlanks: string[] = [];

  const closeCurrent = () => {
    if (current && !definitions.has(current.label)) {
      definitions.set(current.label, { block: current.lines.join("\n"), refs: current.refs });
    }
    current = null;
    pendingBlanks = [];
  };
  const addRefs = (text: string) => {
    for (const m of text.matchAll(FOOTNOTE_REF_RE)) {
      references.add(m[1]);
      current?.refs.add(m[1]);
    }
  };

  for (const line of md.split("\n")) {
    const fence = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (fence) {
      closeCurrent();
      if (!inFence) {
        inFence = true;
        fenceMarker = fence[1];
      } else if (fence[1][0] === fenceMarker[0] && fence[1].length >= fenceMarker.length) {
        inFence = false;
      }
      continue;
    }
    if (inFence) continue;

    const def = FOOTNOTE_DEF_RE.exec(line);
    if (def) {
      closeCurrent();
      current = { label: def[1], lines: [line], refs: new Set() };
      addRefs(line.slice(def[0].length));
      continue;
    }

    if (current) {
      if (!line.trim()) {
        pendingBlanks.push(line);
        continue;
      }
      const indented = /^(?: {4}|\t)/.test(line);
      if (pendingBlanks.length === 0 || indented) {
        current.lines.push(...pendingBlanks, line);
        pendingBlanks = [];
        addRefs(line);
        continue;
      }
      closeCurrent();
    }
    addRefs(line);
  }
  closeCurrent();

  return { definitions, references };
}

/**
 * Gives every section the footnote definitions it references but does not
 * itself contain (#60).
 *
 * Sections split on `///` (and auto page breaks) are rendered one by one, so
 * a marker in one section cannot see a definition in another: the marker is
 * left as literal `[^1]` text and the footnote is lost. Appending a copy of
 * the missing definitions lets each section resolve its own markers, and the
 * footnotes then print at the end of the section that cites them — the same
 * place they land when marker and definition already share a section.
 *
 * A copied definition is only ever added where its label is referenced —
 * directly, or from inside another definition the section needs — so no
 * section gains a footnote it does not use.
 */
export function shareFootnoteDefinitions(sections: MarkdownSection[]): MarkdownSection[] {
  if (sections.length < 2) return sections;

  const scans = sections.map((sec) => scanFootnotes(sec.content));
  const allDefinitions = new Map<string, { block: string; refs: Set<string> }>();
  for (const scan of scans) {
    for (const [label, def] of scan.definitions) {
      if (!allDefinitions.has(label)) allDefinitions.set(label, def);
    }
  }
  if (allDefinitions.size === 0) return sections;

  return sections.map((sec, i) => {
    const { definitions, references } = scans[i];
    const missing: string[] = [];
    // Breadth-first over cited labels: a copied definition may cite others.
    // Iterating a Set while adding to it visits the new entries too.
    const wanted = new Set(references);
    for (const label of wanted) {
      const def = allDefinitions.get(label);
      if (def === undefined || definitions.has(label)) continue;
      missing.push(def.block);
      for (const ref of def.refs) wanted.add(ref);
    }
    if (missing.length === 0) return sec;
    return { ...sec, content: `${sec.content}\n\n${missing.join("\n\n")}` };
  });
}

/**
 * Drops lines that consist of nothing but an inline `%%…%%` comment, so they
 * cost no vertical space in the PDF. Complements removeEmptyBlocks: it covers
 * the comment-only *paragraph*, while this handles the comment-only *line*
 * inside a paragraph, where Obsidian leaves a `<br>` behind rather than an
 * empty element — a shape no DOM-level pass can recognise.
 *
 * A line is a comment-only line when it begins with `%%` (up to three leading
 * spaces) and closes on the same line with nothing visible after the closing
 * `%%`. That narrow rule is what the #53 reporter hit, and keeping it narrow
 * means anything else — multi-line `%% … %%` blocks, indented deeper, or with
 * text after the closer, plus inline comments between words — renders exactly
 * as before, however Obsidian treats it. The body of a multi-line block is
 * stripped by the renderer anyway, so it needs no handling here.
 *
 * Deliberately a source-level pass: what never reaches the renderer can leave
 * nothing behind. Fenced code is tracked, so a `%%` inside ``` fences is
 * literal text and must survive. (It needs *no* per-line construct tracking:
 * a `%%` opening a fenced block is still a comment open, the close hunt skips
 * fences until the pair ends, and a line inside a fence is protected by the
 * flag set when the fence opened.)
 */
/** Updates CommonMark fenced-code tracking for one line; returns true on a fence delimiter line. */
function updateFenceState(line: string, state: { inFence: boolean; marker: string }): boolean {
  // Obsidian's fence test: up to three leading spaces, 3+ backticks or tildes.
  const fence = /^ {0,3}(`{3,}|~{3,})/.exec(line);
  if (!fence) return false;
  if (!state.inFence) {
    state.inFence = true;
    state.marker = fence[1];
  } else if (fence[1][0] === state.marker[0] && fence[1].length >= state.marker.length) {
    state.inFence = false; // CommonMark close: same char, at least as long.
  }
  return true;
}

type BlockAlign = Exclude<TextAlign, "auto">;
type AlignDirective =
  | { kind: "next"; align: BlockAlign }
  | { kind: "start"; align: BlockAlign }
  | { kind: "end" };

// Up to three leading spaces, like stripCommentLines: deeper is indented code or
// list content, where the text is literal.
const ALIGN_COMMENT_RE =
  /^ {0,3}(?:%%[ \t]*(align(?:-start)?)[ \t]*:[ \t]*(left|center|right|justify)[ \t]*%%|<!--[ \t]*(align(?:-start)?)[ \t]*:[ \t]*(left|center|right|justify)[ \t]*-->)[ \t]*$/i;
const ALIGN_END_RE =
  /^ {0,3}(?:%%[ \t]*align-end[ \t]*%%|<!--[ \t]*align-end[ \t]*-->)[ \t]*$/i;

function parseAlignmentDirective(line: string): AlignDirective | null {
  if (ALIGN_END_RE.test(line)) return { kind: "end" };
  const match = ALIGN_COMMENT_RE.exec(line);
  if (!match) return null;
  const keyword = (match[1] ?? match[3]).toLowerCase();
  const align = (match[2] ?? match[4]).toLowerCase() as BlockAlign;
  return keyword === "align-start" ? { kind: "start", align } : { kind: "next", align };
}

/** True for a line stripCommentLines drops. Counted via split, not regex: N `%%`
 *  occurrences split the line into N+1 segments, and toggling at each `%%`
 *  leaves the line's tail outside the comment only when the occurrence count is
 *  even — i.e. an odd segment count. The tail must also be blank. So
 *  "%%comment%%" (2 occurrences, 3 segments, blank tail) drops; "%%" (a
 *  multi-line block's opener) and "%%a%% text %%" (tail ends inside the
 *  comment, so "a text" is visible) both stay. */
function isCommentOnlyLine(line: string): boolean {
  if (!/^ {0,3}%%/.test(line)) return false;
  const segments = line.split("%%");
  return segments.length % 2 === 1 && !segments[segments.length - 1].trim();
}

type CommentCloser = "%%" | "-->";

/** Tracks multi-line `%% … %%` and `<!-- … -->` blocks. Given the closer being
 *  awaited before this line (null outside a comment), returns the one awaited
 *  after it. Only a line *starting* with the opener counts, so a stray `%%` in
 *  prose or inline code cannot swallow the rest of the note. */
function nextCommentCloser(line: string, awaiting: CommentCloser | null): CommentCloser | null {
  if (awaiting === "-->") return line.includes("-->") ? null : awaiting;
  const oddPercents = line.split("%%").length % 2 === 0;
  if (awaiting === "%%") return oddPercents ? null : awaiting;
  if (/^ {0,3}%%/.test(line) && oddPercents) return "%%";
  if (/^ {0,3}<!--/.test(line) && !line.includes("-->")) return "-->";
  return null;
}

/**
 * Converts alignment comment directives (`%% align: ... %%`, `<!-- align: ... -->`,
 * `align-start`, `align-end`) into isolated HTML marker spans so Obsidian's
 * MarkdownRenderer preserves them for `applyAlignmentMarkers`. Directives in
 * code or inside a longer comment are left alone.
 *
 * Markers are written lazily, right before the next visible line, rather than
 * where the directive stood. Sections render separately, so state must be
 * restated after a page break; and a section holding only a marker would
 * otherwise print as a blank page. Nesting is resolved here too: ending an inner
 * range restates the outer one, so the DOM pass only tracks one range.
 */
export function preprocessAlignmentDirectives(md: string): string {
  const out: string[] = [];
  const fenceState = { inFence: false, marker: "" };
  let awaiting: CommentCloser | null = null;
  const ranges: BlockAlign[] = [];
  let pending: BlockAlign | null = null;
  /** The range the current section's markers have declared so far. */
  let declared: BlockAlign | null = null;

  // Blank lines around the marker isolate it in its own <p> without interfering
  // with adjacent headings, lists, blockquotes, or callouts.
  const emit = (token: string) =>
    out.push("", `<span class="mpdf-align-marker mpdf-align-${token}"></span>`, "");

  const declare = () => {
    const range = ranges[ranges.length - 1] ?? null;
    if (range !== declared) emit(range ? `start-${range}` : "end");
    declared = range;
    if (pending) emit(`next-${pending}`);
    pending = null;
  };

  for (const line of normalizeMarkdown(md).split("\n")) {
    // Checked first because splitMarkdownSections cuts here regardless of context.
    if (PAGE_BREAK_RE.test(line)) {
      declared = null;
      out.push(line);
      continue;
    }

    if (!awaiting) {
      const wasInFence = fenceState.inFence;
      if (updateFenceState(line, fenceState) || wasInFence) {
        if (!wasInFence) declare();
        out.push(line);
        continue;
      }

      const directive = parseAlignmentDirective(line);
      if (directive) {
        if (directive.kind === "next") pending = directive.align;
        else if (directive.kind === "start") ranges.push(directive.align);
        else ranges.pop();
        // The directive ends the paragraph above it, as any comment line does.
        out.push("");
        continue;
      }
    }

    const inComment = awaiting !== null;
    awaiting = nextCommentCloser(line, awaiting);
    if (!inComment && !awaiting && line.trim() && !isCommentOnlyLine(line)) declare();
    out.push(line);
  }

  return out.join("\n");
}

export function stripCommentLines(md: string): string {
  const out: string[] = [];
  const fenceState = { inFence: false, marker: "" };
  for (const line of md.split("\n")) {
    if (updateFenceState(line, fenceState) || fenceState.inFence) {
      out.push(line);
      continue;
    }
    if (isCommentOnlyLine(line)) continue;
    out.push(line);
  }
  return out.join("\n");
}

/** True when RTL script chars (Arabic, Hebrew, etc.) exceed 10 % of all
 *  alpha chars — ratio-based so mixed-script notes lean toward the majority. */
const RTL_CHARS   = /[\u0590-\u08FF\uFB1D-\uFDFD\uFE70-\uFEFC]/g;
const TOTAL_ALPHA = /[A-Za-z\u0590-\u08FF\uFB1D-\uFDFD\uFE70-\uFEFC]/g;
export function isRTLContent(text: string): boolean {
  const rtl   = (text.match(RTL_CHARS)   ?? []).length;
  const total = (text.match(TOTAL_ALPHA) ?? []).length;
  return total > 0 && rtl / total > 0.1;
}

// ─── Rendered-HTML cleanup ──────────────────────────────────────────────────────

// Pre-compiled once. String.replace() and String.matchAll() both reset a
// regex's lastIndex to 0 on each call, so module-level g-flagged constants are safe.
const SLUG_STRIP = /[^\p{L}\p{N}\s-]/gu;
const SLUG_SPACE = /\s+/g;
const SLUG_DASH  = /-+/g;

function slugifyHeading(text: string): string {
  return text
    .toLowerCase()
    .replace(SLUG_STRIP, "")
    .trim()
    .replace(SLUG_SPACE, "-")
    .replace(SLUG_DASH,  "-");
}

// Strips Obsidian-specific artefacts from rendered HTML so the output is
// clean for pagination and export: assigns stable heading IDs for anchor
// links, removes external-link decorators and copy-code buttons, force-expands
// callouts, strips top-level theme <style>/<script> injections while
// preserving styles embedded inside SVGs (mermaid stores its theme CSS there),
// and drops blocks that rendered empty (handled by removeEmptyBlocks below).
function postProcessRenderedHTML(root: HTMLElement): void {
  restoreLiteralHTML(root);

  // Stable, deduplicated IDs so in-page anchor links work across shadow DOMs.
  const seen = new Map<string, number>();
  root.querySelectorAll("h1,h2,h3,h4,h5,h6").forEach((el) => {
    const text = el.textContent || "";
    const base = slugifyHeading(text);
    if (!base) return;
    const count = seen.get(base) ?? 0;
    seen.set(base, count + 1);
    el.id = count === 0 ? base : `${base}-${count}`;
  });

  // The external-link class triggers a ↗ icon via theme CSS — meaningless in print.
  root.querySelectorAll<HTMLAnchorElement>("a").forEach((a) => {
    a.classList.remove("external-link");

    // Rewrite anchor hrefs to match the slugified IDs assigned above,
    // covering both wikilink data-href and standard markdown anchors.
    const target = a.getAttribute("data-href") ?? a.getAttribute("href");
    if (target?.startsWith("#")) {
      a.setAttribute("href", "#" + slugifyHeading(target.slice(1)));
    }
  });

  root.querySelectorAll(".copy-code-button").forEach((el) => el.remove());

  // Force-expand callouts: remove fold controls and collapsed state.
  root.querySelectorAll<HTMLElement>(".callout").forEach((callout) => {
    callout.removeAttribute("data-callout-fold");
    callout.classList.remove("is-collapsed");
    callout.querySelectorAll(".callout-fold").forEach((el) => el.remove());
  });

  // Drop theme-injected top-level <style>/<script> nodes — they can break the
  // export <head> if they contain `</style>`, and are not needed in the PDF.
  // Styles inside <svg> are kept: mermaid embeds its theme CSS directly there.
  root.querySelectorAll("style, script").forEach((el) => {
    if (!el.closest("svg")) el.remove();
  });

  applyAlignmentMarkers(root);
  removeEmptyBlocks(root);
}

/**
 * Reads `.mpdf-align-marker` spans placed by `preprocessAlignmentDirectives`,
 * removes the markers (and any empty host paragraphs), and stamps
 * `data-mpdf-align` directly on target block elements so pagination splitting
 * via `cloneNode(false)` preserves per-block alignment across page breaks.
 */
export function applyAlignmentMarkers(root: HTMLElement): void {
  let nextAlign: BlockAlign | null = null;
  let rangeAlign: BlockAlign | null = null;

  for (const child of Array.from(root.children) as HTMLElement[]) {
    const isSelfMarker = child.classList.contains("mpdf-align-marker");
    const markers = isSelfMarker
      ? [child]
      : Array.from(child.querySelectorAll<HTMLElement>(".mpdf-align-marker"));

    if (markers.length > 0) {
      for (const marker of markers) {
        for (const cls of Array.from(marker.classList)) {
          const nextMatch = /^mpdf-align-next-(left|center|right|justify)$/.exec(cls);
          if (nextMatch) { nextAlign = nextMatch[1] as BlockAlign; continue; }
          const startMatch = /^mpdf-align-start-(left|center|right|justify)$/.exec(cls);
          if (startMatch) { rangeAlign = startMatch[1] as BlockAlign; continue; }
          if (cls === "mpdf-align-end") { rangeAlign = null; }
        }
        if (!isSelfMarker) marker.remove();
      }

      if (isSelfMarker || (!child.textContent?.trim() && child.querySelectorAll(":not(br)").length === 0)) {
        child.remove();
        continue;
      }
    }

    // Left behind by a stripped comment and about to be dropped by
    // removeEmptyBlocks, so it must not use up a directive meant for real content.
    if (child.tagName === "P" && !child.textContent?.trim() && child.children.length === 0) continue;

    const effective = nextAlign ?? rangeAlign;
    if (effective && child.tagName !== "PRE") {
      child.setAttribute("data-mpdf-align", effective);
    }
    nextAlign = null;
  }
}

/**
 * Drops blocks that rendered empty, so the paginator never budgets vertical
 * space for them.
 *
 * Obsidian turns a line that *begins* with a `%%` comment into a block boundary
 * and then strips the comment text, leaving an empty element behind — the stray
 * blank line this exists to remove. Since every `p` carries `margin-bottom`,
 * the gap is a line box *plus* the paragraph spacing, not a hairline.
 *
 * A comment-only line that sits *inside* a paragraph (no blank lines around it)
 * is a different shape: the renderer strips the comment text and leaves an
 * orphaned `<br>` in the surviving paragraph, which no empty-block pass can
 * recognise. That case is handled upstream by stripCommentLines() dropping the
 * line from the source before rendering; this pass is the backstop for the
 * block-level ghost.
 *
 * Obsidian emits no trace of comments in the rendered HTML, so this cannot be
 * comment-specific: it drops any empty element of these kinds. `p` is the case
 * that was reported; the rest are there because each one keeps visible space or
 * chrome once its contents are gone — a `blockquote` keeps its border and
 * background, and `ul`/`ol` keep `padding-inline-start` plus a `margin-bottom`,
 * so emptying only the `li` would leave the gap behind one level up. Fenced and
 * inline code are safe by construction — they render as `pre`/`code`, which
 * always carry children or text.
 *
 * Known limitation: a callout whose only content is a comment survives, because
 * `.callout` is a `div` and so never matches this selector. Handled separately
 * it would mean trusting a DOM shape this repo cannot verify.
 */
export function removeEmptyBlocks(root: HTMLElement): void {
  // `ul`/`ol` only ever match here after every one of their `li` children has
  // already gone, since those are visited first — see the reverse pass below.
  const blocks = root.querySelectorAll("p, li, ul, ol, blockquote");

  // Reverse order, deliberately. querySelectorAll walks in pre-order, so a
  // forward pass would judge <blockquote><p></p></blockquote> while the
  // blockquote still held its <p> child, and leave the empty box behind.
  // Backwards, the inner <p> is removed first and the blockquote then qualifies
  // on the same pass. The NodeList is a static snapshot, so removing as we go is
  // safe.
  for (let i = blocks.length - 1; i >= 0; i--) {
    const el = blocks[i];
    if (!(el.textContent ?? "").trim() && el.children.length === 0) el.remove();
  }
}

// ─── Literal HTML (enableHTML off) ─────────────────────────────────────────────

// Private-use stand-in for `<`. An entity would print as `&lt;` wherever the
// renderer sees code this file did not recognise, such as indented code.
const LITERAL_LT = "\uE03C";

const TAG_START_RE = /<(?=[!?]|\/?[a-zA-Z][\w-]*(?:[\s/>]|$))/gm;
const literalizeTags = (text: string): string => text.replace(TAG_START_RE, LITERAL_LT);

// Inline constructs the renderer must see untouched. None but display math on its
// own line can cross a blank line. Code spans are matched only to be literalized
// whole: their stand-ins are restored, so a mispaired backtick cannot hide a tag.
const WITHIN_BLOCK = /(?:(?!\n[ \t>]*\n)[^])*?/.source;
const INLINE_RE = new RegExp([
  /\\[^]/.source,                                                        // backslash escape
  /\]\(<[^<>\n]*>(?=[ \t)])/.source,                                     // [text](<url>)
  `(?<!\`)(?<ticks>\`+)(?!\`)${WITHIN_BLOCK}(?<!\`)\\k<ticks>(?!\`)`,    // code span
  /(?<=^[ \t>]*(?:(?:[-*+]|\d+[.)])[ \t]+)?)\$\$[^]*?\$\$/.source,       // display math block
  `\\$\\$${WITHIN_BLOCK}\\$\\$`,                                         // display math in text
  /\$(?![\s$])(?:\\[^]|(?!\n[ \t>]*\n)[^$\\])*?(?<!\s)\$(?!\d)/.source,  // inline math
  `%%${WITHIN_BLOCK}%%`,                                                 // Obsidian comment
  `<!--${WITHIN_BLOCK}-->`,                                              // HTML comment
  TAG_START_RE.source,
].join("|"), "gm");

const literalizeInline = (text: string): string =>
  text.replace(INLINE_RE, (match) => {
    if (match === "<") return LITERAL_LT;
    return match[0] === "`" ? literalizeTags(match) : match;
  });

/** `"quote"`, or the content indent of a list item. */
type MarkdownContainer = "quote" | number;

/** Strips the open containers' prefixes off a line, stopping at the first one the
 *  line has left. Returns how many still hold, and the text inside them. */
function enterContainers(line: string, open: MarkdownContainer[]): { depth: number; rest: string } {
  let rest = line;
  let depth = 0;
  for (; depth < open.length; depth++) {
    const container = open[depth];
    if (container === "quote") {
      const prefix = /^ {0,3}> ?/.exec(rest);
      if (!prefix) break;
      rest = rest.slice(prefix[0].length);
    } else if (rest.trim()) {
      if (rest.search(/\S/) < container) break;
      rest = rest.slice(container);
    }
  }
  return { depth, rest };
}

/**
 * Makes HTML tags in markdown show as text. Code, math, comments and
 * `<https://…>` autolinks are left alone. restoreLiteralHTML() must run on the
 * rendered result.
 *
 * Fences are tracked through the quotes and list items they sit in, because a
 * fence ends with its container and a deeper-indented one is just content.
 */
export function literalizeHTML(md: string): string {
  const out: string[] = [];
  let text: string[] = [];
  const flush = () => {
    if (text.length) out.push(literalizeInline(text.join("\n")));
    text = [];
  };

  let open: MarkdownContainer[] = [];
  let fence: string | null = null;
  let awaiting: CommentCloser | null = null;

  for (const line of md.split("\n")) {
    // splitMarkdownSections cuts here whatever the context, so nothing carries over.
    if (PAGE_BREAK_RE.test(line)) {
      flush();
      out.push(line);
      open = [];
      fence = awaiting = null;
      continue;
    }

    if (awaiting) {
      const closer: CommentCloser = awaiting;
      awaiting = nextCommentCloser(line, awaiting);
      const end = awaiting ? line.length : line.indexOf(closer) + closer.length;
      out.push(line.slice(0, end) + literalizeInline(line.slice(end)));
      continue;
    }

    const entered = enterContainers(line.replace(/\t/g, "    "), open);
    let rest = entered.rest;
    if (fence !== null && entered.depth === open.length) {
      out.push(line);
      const closer = /^ {0,3}(`{3,}|~{3,}) *$/.exec(rest)?.[1];
      if (closer && closer[0] === fence[0] && closer.length >= fence.length) fence = null;
      continue;
    }
    fence = null;
    open.length = entered.depth;

    for (;;) {
      const quote = /^ {0,3}> ?/.exec(rest);
      const item = quote ? null : /^( {0,3}(?:[-*+]|\d{1,9}[.)]))( +|$)/.exec(rest);
      if (quote) open.push("quote");
      // Five or more spaces after the marker are indented code inside the item.
      else if (item) open.push(item[1].length + (item[2].length > 4 ? 1 : Math.max(1, item[2].length)));
      else break;
      rest = rest.slice(quote ? quote[0].length : open[open.length - 1] as number);
    }

    fence = /^ {0,3}(`{3,}(?=[^`]*$)|~{3,})/.exec(rest)?.[1] ?? null;
    if (fence === null) awaiting = nextCommentCloser(rest, null);
    if (fence !== null || awaiting) {
      flush();
      out.push(line);
    } else {
      text.push(line);
    }
  }
  flush();
  return out.join("\n");
}

/** Turns literalizeHTML()'s stand-ins back into visible `<` characters. */
export function restoreLiteralHTML(root: HTMLElement): void {
  const walker = root.ownerDocument.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const node = walker.currentNode;
    if (node.nodeValue?.includes(LITERAL_LT)) node.nodeValue = node.nodeValue.replaceAll(LITERAL_LT, "<");
  }
  const encoded = encodeURIComponent(LITERAL_LT);
  for (const name of ["alt", "title", "aria-label", "href", "data-href"]) {
    root.querySelectorAll(`[${name}]`).forEach((el) => {
      const value = el.getAttribute(name) ?? "";
      const restored = value.replaceAll(LITERAL_LT, "<").replaceAll(encoded, "%3C");
      if (restored !== value) el.setAttribute(name, restored);
    });
  }
}

// ─── Async post-processor waits ────────────────────────────────────────────────

/** Waits for mermaid code blocks to be converted to SVGs by Obsidian's post-processor.
 *  Resolves immediately if already rendered; times out per diagram after 5 s. */
async function waitForMermaidDiagrams(el: HTMLElement): Promise<void> {
  const containers = Array.from(el.querySelectorAll<HTMLElement>(".mermaid"));
  if (containers.length === 0) return;
  const TIMEOUT_MS = 5000;
  await Promise.all(
    containers.map(
      (m) =>
        new Promise<void>((resolve) => {
          if (m.querySelector("svg")) { resolve(); return; }
          const timer = window.setTimeout(() => { obs.disconnect(); resolve(); }, TIMEOUT_MS);
          const obs = new MutationObserver(() => {
            if (m.querySelector("svg")) {
              window.clearTimeout(timer);
              obs.disconnect();
              resolve();
            }
          });
          obs.observe(m, { childList: true, subtree: true });
        }),
    ),
  );
}

/** Waits for MathJax to finish typesetting `.math` spans (native math and
 *  Latex Suite equations share the same renderer).
 *
 *  `MathJax.startup.promise` is awaited first as a cheap early gate — it
 *  resolves once, at MathJax's initial boot, so it proves nothing about
 *  whether this particular render pass is finished. The real wait is a
 *  per-element `mjx-container` observer, followed by
 *  `waitForMathJaxStylesheetStable()`: MathJax's CHTML `adaptiveCSS` mode
 *  writes per-glyph rules to a shared stylesheet incrementally as new
 *  characters are encountered, and DOM insertion of `mjx-container` alone
 *  doesn't guarantee that write has landed yet. Bounded at 8s + 2.5s so a
 *  stuck render can't hang the export indefinitely. */
async function waitForMathRendering(el: HTMLElement): Promise<void> {
  const containers = Array.from(el.querySelectorAll<HTMLElement>(".math"));
  if (containers.length === 0) return;

  const mathJax = (window as unknown as {
    MathJax?: { startup?: { promise?: Promise<unknown> } };
  }).MathJax;
  if (mathJax?.startup?.promise) {
    try { await mathJax.startup.promise; } catch { /* fall through to per-element wait */ }
  }

  const TIMEOUT_MS = 8000;
  await Promise.all(
    containers
      .filter((m) => !m.querySelector("mjx-container"))
      .map(
        (m) =>
          new Promise<void>((resolve) => {
            const timer = window.setTimeout(() => { obs.disconnect(); resolve(); }, TIMEOUT_MS);
            const obs = new MutationObserver(() => {
              if (m.querySelector("mjx-container")) {
                window.clearTimeout(timer);
                obs.disconnect();
                resolve();
              }
            });
            obs.observe(m, { childList: true, subtree: true });
          }),
      ),
  );

  await waitForMathJaxStylesheetStable();
}

// ─── Render pipeline ────────────────────────────────────────────────────────────

/** Renders a markdown string to a detached HTML element via Obsidian's
 *  MarkdownRenderer, waiting for Mermaid/MathJax post-processors and web
 *  fonts to finish before returning the cleaned-up result. */
export async function renderMarkdownToEl(
  app: App,
  markdown: string,
  sourcePath: string,
  component: Component,
): Promise<HTMLElement> {
  const temp = createDiv();
  // Attached offscreen so Obsidian's async post-processors (mermaid, math) run in a real DOM context.
  temp.setCssStyles({ position: "fixed", top: "0", left: "-99999px", visibility: "hidden", pointerEvents: "none" });
  activeDocument.body.appendChild(temp);
  try {
    await MarkdownRenderer.render(app, markdown, temp, sourcePath, component);
    // Flushes Obsidian's MathJax render queue — MarkdownRenderer.render()'s own
    // promise can resolve before queued math has actually finished typesetting.
    // Bounded with a race: on a cold Obsidian session (MathJax not yet used
    // anywhere in this window), this has been observed to hang far longer than
    // expected instead of resolving, blocking the whole render indefinitely.
    // waitForMathRendering()/waitForMathJaxStylesheetStable() below are the
    // real, already-bounded correctness check regardless of whether this
    // resolves in time — so there's no harm in giving up on it early.
    const FINISH_RENDER_MATH_TIMEOUT_MS = 3000;
    try {
      let timer: number;
      await Promise.race([
        finishRenderMath().finally(() => window.clearTimeout(timer)),
        new Promise<void>((resolve) => { timer = window.setTimeout(resolve, FINISH_RENDER_MATH_TIMEOUT_MS); }),
      ]);
    } catch (err) {
      console.warn("[advanced-pdf-export] finishRenderMath failed:", err);
    }
    await waitForMermaidDiagrams(temp);
    await waitForMathRendering(temp);
    // Wait for MathJax's lazily-loaded @font-face files to arrive before we
    // clone nodes; glyphs in unloaded font ranges render as invisible characters.
    const docFonts = (activeDocument as Document & { fonts?: { ready?: Promise<unknown> } }).fonts;
    if (docFonts) {
      try { await docFonts.ready; } catch { /* non-critical */ }
    }
  } finally {
    activeDocument.body.removeChild(temp);
  }
  postProcessRenderedHTML(temp);
  return temp;
}

/** Fires MathJax's one-time cold-start boot and `adaptiveCSS` setup for the
 *  font families most often missing on a session's first real render (bold,
 *  AMS symbols, blackboard-bold, fraktur, calligraphic, sans-serif,
 *  typewriter, vector) as soon as the plugin loads, in the background —
 *  rather than paying that cost the first time the user actually renders.
 *
 *  Deliberately goes through the same `renderMarkdownToEl` pipeline used for
 *  real renders instead of calling `renderMath()`/`finishRenderMath()`
 *  directly: Obsidian only creates its global `MathJax` object lazily, the
 *  first time something is typeset through its markdown post-processor
 *  pipeline. Calling `renderMath()` directly before that has happened throws
 *  `ReferenceError: MathJax is not defined` instead of triggering the load.
 *
 *  Fire-and-forget: nothing downstream awaits this, and the real render path
 *  still verifies completion correctly on its own regardless of whether this
 *  has finished. */
export async function warmUpMathJax(app: App): Promise<void> {
  const component = new Component();
  component.load();
  try {
    await renderMarkdownToEl(
      app,
      "$\\mathbf{A}+\\mathfrak{A}+\\mathcal{A}+\\mathsf{A}+\\mathtt{A}+\\mathbb{A}+\\aleph+\\vec{v}$",
      "",
      component,
    );
  } catch (err) {
    console.warn("[advanced-pdf-export] MathJax warm-up failed (non-fatal):", err);
  } finally {
    component.unload();
  }
}
