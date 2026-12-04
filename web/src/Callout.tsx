import { defaultProps } from "@blocknote/core";
import { createReactBlockSpec } from "@blocknote/react";

// Callout kinds, saved as Obsidian callouts (`> [!tip]`), so the file stays plain
// markdown that Obsidian and GitHub both render. Clicking the icon cycles the kind.
export const CALLOUT_KINDS = {
  note: "💡",
  tip: "✅",
  warning: "⚠️",
  danger: "🚨",
} as const;
export type CalloutKind = keyof typeof CALLOUT_KINDS;
const KINDS = Object.keys(CALLOUT_KINDS) as CalloutKind[];

export const calloutBlock = createReactBlockSpec(
  {
    type: "callout",
    propSchema: {
      textColor: defaultProps.textColor,
      kind: { default: "note" as CalloutKind, values: KINDS },
    },
    content: "inline",
  },
  {
    render: ({ block, editor, contentRef }) => (
      <div className={`callout callout-${block.props.kind}`}>
        <button
          className="callout-icon"
          contentEditable={false}
          title={`${block.props.kind} (click to change)`}
          onClick={() => {
            const next = KINDS[(KINDS.indexOf(block.props.kind) + 1) % KINDS.length];
            editor.updateBlock(block, { props: { kind: next } });
          }}
        >
          {CALLOUT_KINDS[block.props.kind]}
        </button>
        <div className="callout-text" ref={contentRef} />
      </div>
    ),
  },
);

/** `> [!kind]` opens a callout; Obsidian also allows a title and a +/- fold marker after it. */
const CALLOUT_START = /^>\s*\[!(\w+)\][+-]?\s?(.*)$/;

export type MdSegment = { kind: "md"; text: string } | { kind: "callout"; type: CalloutKind; text: string };

/** Splits page markdown into plain runs and callouts (skipping fenced code). */
export function splitCallouts(md: string): MdSegment[] {
  const out: MdSegment[] = [];
  const lines = md.split("\n");
  let plain: string[] = [];
  let inFence = false;
  const pushPlain = () => {
    if (plain.join("").trim()) out.push({ kind: "md", text: plain.join("\n") });
    plain = [];
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*(```|~~~)/.test(line)) inFence = !inFence;
    const m = !inFence && line.match(CALLOUT_START);
    if (!m) {
      plain.push(line);
      continue;
    }
    pushPlain();
    const type = (m[1].toLowerCase() in CALLOUT_KINDS ? m[1].toLowerCase() : "note") as CalloutKind;
    const body = m[2] ? [m[2]] : [];
    while (i + 1 < lines.length && lines[i + 1].startsWith(">")) body.push(lines[++i].replace(/^>\s?/, ""));
    out.push({ kind: "callout", type, text: body.join("\n") });
  }
  pushPlain();
  return out;
}

/** A callout as Obsidian markdown: `> [!kind]` then its text, each line quoted. */
export function calloutToMarkdown(kind: CalloutKind, text: string): string {
  return [`> [!${kind}]`, ...text.trim().split("\n").map((l) => l.trimStart()).map((l) => (l ? `> ${l}` : ">"))].join("\n");
}
