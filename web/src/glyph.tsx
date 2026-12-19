import { GLYPHS, type GlyphName, pathOfArt } from "./glyphs.ts";

const PATHS = new Map<GlyphName, string>();

function pathOf(name: GlyphName): string {
  const path = PATHS.get(name) ?? pathOfArt(GLYPHS[name].art);
  PATHS.set(name, path);
  return path;
}

export interface GlyphProps {
  readonly name: GlyphName;
  /** In CSS pixels. Others would blur its edges (AC-U164). */
  readonly size?: 12 | 24 | 48;
  /** For one without a text beside it: what a screen reader says and the tooltip shows. */
  readonly label?: string | undefined;
}

/** A drawing in the color of the text. Without a label it is hidden from screen readers. */
export function Glyph({ name, size = 12, label }: GlyphProps) {
  const drawing = <path d={pathOf(name)} />;
  const shape = {
    className: "glyph",
    viewBox: "0 0 12 12",
    width: size,
    height: size,
    shapeRendering: "crispEdges",
  } as const;
  if (label === undefined) {
    return (
      <svg {...shape} aria-hidden="true">
        {drawing}
      </svg>
    );
  }
  return (
    <svg {...shape} role="img" aria-label={label}>
      <title>{label}</title>
      {drawing}
    </svg>
  );
}
