// The dark variant of the architecture picture: the same drawing as docs/assets/ergando-architecture.svg
// with every color swapped for one that works on the night blue of the dark theme. Text gets light colors, boxes
// dark tints of their hue, lines lighter strokes; contrast of text on its box is at least 4.5:1. A color the map does
// not know stops the build, so a new color in the drawing cannot slip through unseen.

/** The panel's background in the dark theme (--figure-bg), so the picture sits in it without an edge */
export const DARK_BACKGROUND = "#0F2A35";

/** Colors of <text> */
const TEXT: Record<string, string> = {
  "#111827": "#F3F6F8",
  "#1F2937": "#E2EAF0",
  "#374151": "#C9D6DE",
  "#4B5563": "#A9BCC7",
  "#6B7280": "#93A7B4",
  "#4F46E5": "#A5B4FC",
  "#6D28D9": "#C4B5FD",
  "#4C1D95": "#DDD6FE",
  "#1D4ED8": "#93C5FD",
  "#1E3A8A": "#BFDBFE",
  "#047857": "#6EE7B7",
  "#064E3B": "#A7F3D0",
  "#C2410C": "#FDBA74",
  "#9A3412": "#FED7AA",
  "#7C2D12": "#FFEDD5",
  "#B91C1C": "#FCA5A5",
  "#7F1D1D": "#FECACA",
};

/** Fills of shapes: the boxes */
const FILL: Record<string, string> = {
  "#FFFFFF": "#1B353F",
  "#FAFAFF": "#132F3B",
  "#F3F4F6": "#19333D",
  "#E5E7EB": "#253D47",
  "#EDE9FE": "#233254",
  "#DBEAFE": "#163854",
  "#D1FAE5": "#0F3E40",
  "#FFEDD5": "#3A2E24",
  "#FFF7ED": "#272C2B",
  "#FEE2E2": "#3A2730",
};

/** Strokes: frames, lines and arrows */
const STROKE: Record<string, string> = {
  "#9CA3AF": "#4F6B79",
  "#6B7280": "#7D93A0",
  "#4B5563": "#8299A6",
  "#4F46E5": "#818CF8",
  "#8B5CF6": "#A78BFA",
  "#6D28D9": "#A78BFA",
  "#3B82F6": "#60A5FA",
  "#10B981": "#34D399",
  "#6EE7B7": "#2C7A62",
  "#C2410C": "#FB923C",
  "#F97316": "#FB923C",
  "#FB923C": "#B8642E",
  "#EF4444": "#F87171",
  "#B91C1C": "#F87171",
};

export class UnknownColorError extends Error {}

/** The drawing for the dark theme; throws on a color the maps above do not know */
export function darkSvg(svg: string): string {
  let background = false;
  const dark = svg.replace(/<(\w+)((?:\s+[\w:-]+="[^"]*")*)\s*(\/?)>/g, (tag, name: string, attrs: string, close: string) => {
    if (!/(?:fill|stroke)="#/i.test(attrs)) return tag;
    const swapped = attrs.replace(/\s(fill|stroke)="(#[0-9A-Fa-f]{3,8})"/g, (_m, attr: string, color: string) => {
      const c = color.toUpperCase();
      // The first full-size rectangle is the picture's background
      if (!background && name === "rect" && attr === "fill" && !/\sx="/.test(attrs) && /\swidth="\d+"/.test(attrs)) {
        background = true;
        return ` fill="${DARK_BACKGROUND}"`;
      }
      const map = attr === "stroke" ? STROKE : name === "text" || name === "tspan" ? TEXT : FILL;
      const next = map[c];
      if (!next) throw new UnknownColorError(`The dark architecture picture has no color for ${attr} ${c} on <${name}>`);
      return ` ${attr}="${next}"`;
    });
    return `<${name}${swapped}${close ? "/" : ""}>`;
  });
  // Any color left over (in a style, a gradient, a tag the pattern missed) would still be the light one
  const known = new Set([DARK_BACKGROUND, ...Object.values(TEXT), ...Object.values(FILL), ...Object.values(STROKE)]);
  for (const m of dark.matchAll(/#[0-9A-Fa-f]{3,8}\b/g)) {
    if (!known.has(m[0].toUpperCase())) throw new UnknownColorError(`The dark architecture picture still has the color ${m[0]}`);
  }
  return dark;
}
