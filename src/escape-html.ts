// Kept import-free so the paginator can use it without loading Obsidian.

/** Escapes text for use in HTML content or a quoted attribute. */
export function escapeHTML(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}
