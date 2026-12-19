/** The bag of Satchel, 16 × 16. Each letter is a color of `LOGO_COLORS` (spec §11.4). */
export const LOGO_ART: readonly string[] = [
  "...QQSQQQQSQQ...",
  "..QWWSRRRRSRRr..",
  "..RRRSRRRRSRRr..",
  "...rrSrrrrSrr...",
  "...HHHHHHHHHH...",
  "..HWWLLLLLLLLM..",
  "..HWLLLLLLLLLM..",
  "..LLLLLLLLLLLM..",
  "..ELLLLcgLLLLE..",
  ".PMELLcggdLLEMP.",
  "PPMMEEcggdEEMMPP",
  "PMMMMMEgdEMMMMMP",
  "PMMMMMMEEMMMMMMP",
  "pMMMMMMMMMMMMMMp",
  "pDMMMMMMMMMMMMDp",
  "..DDDDDDDDDDDD..",
];

/** The same in both themes. */
export const LOGO_COLORS: Readonly<Record<string, string>> = {
  S: "#a2513b",
  H: "#ffd3a6",
  W: "#fff6ea",
  L: "#ff9f68",
  E: "#93422f",
  M: "#e2714a",
  D: "#b24f35",
  P: "#f58a5c",
  p: "#b9553a",
  c: "#e2fff8",
  g: "#57e6cb",
  d: "#1f9c90",
  Q: "#b5f5e6",
  R: "#4fd6c0",
  r: "#2a9d92",
};

export interface LogoPart {
  readonly color: string;
  readonly path: string;
}

/** One shape for each color, in a square with a side of 16. `icon.svg` has the same ones. */
export function logoParts(): readonly LogoPart[] {
  return Object.entries(LOGO_COLORS).map(([letter, color]) => ({
    color,
    path: LOGO_ART.flatMap((row, y) =>
      [...row.matchAll(new RegExp(`${letter}+`, "g"))].map(
        ({ index, 0: { length } }) => `M${index} ${y}h${length}v1h-${length}z`,
      ),
    ).join(""),
  }));
}
