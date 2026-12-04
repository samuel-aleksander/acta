// Text properties keep a little inline formatting as markdown, like the rest of the vault:
// **bold**, *italic*, <u>underline</u> (how Obsidian writes underline), and line breaks.

const escapeHtml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** Markdown → HTML that only ever contains <strong>, <em>, <u> and <br>. */
export function inlineMarkdownToHtml(md: string): string {
  return escapeHtml(md)
    .replace(/&lt;u&gt;([\s\S]+?)&lt;\/u&gt;/g, "<u>$1</u>")
    .replace(/\*\*([\s\S]+?)\*\*/g, "<strong>$1</strong>")
    .replace(/(^|[^*])\*(?!\s)([^*\n]+?)\*(?!\*)/g, "$1<em>$2</em>")
    .replace(/\n/g, "<br>");
}

/** The editor's contents (whatever the browser made of ⌘B, ⌘I, ⌘U and Shift+Enter) → markdown. */
export function htmlToInlineMarkdown(root: Node): string {
  const walk = (node: Node): string => {
    if (node.nodeType === Node.TEXT_NODE) return (node.textContent ?? "").replace(/ /g, " ");
    if (!(node instanceof HTMLElement)) return "";
    const tag = node.tagName.toLowerCase();
    if (tag === "br") return "\n";
    const inner = Array.from(node.childNodes).map(walk).join("");
    const style = node.style;
    let out = inner;
    if (out.trim()) {
      const bold = tag === "b" || tag === "strong" || style.fontWeight === "bold" || Number(style.fontWeight) >= 600;
      const italic = tag === "i" || tag === "em" || style.fontStyle === "italic";
      const underline = tag === "u" || style.textDecorationLine.includes("underline") || style.textDecoration.includes("underline");
      if (underline) out = `<u>${out}</u>`;
      if (italic) out = wrap(out, "*");
      if (bold) out = wrap(out, "**");
    }
    // Browsers put each new line in a <div> (or <p>) of its own.
    if ((tag === "div" || tag === "p") && node.previousSibling) out = `\n${out}`;
    return out;
  };
  return Array.from(root.childNodes)
    .map(walk)
    .join("")
    .replace(/\n+$/, "");
}

/** Wrap keeping spaces outside the markers, so "**bold **" doesn't come out as literal stars. */
function wrap(s: string, marker: string): string {
  const m = /^(\s*)([\s\S]*?)(\s*)$/.exec(s)!;
  return `${m[1]}${marker}${m[2]}${marker}${m[3]}`;
}
