import { useMemo } from "react";

import { formatCount } from "../words.ts";
import { compareLines, type LineBlock } from "./compare-lines.ts";
import { markDirections } from "./direction-marks.ts";

export interface ComparisonProps {
  readonly title: string;
  readonly before: string;
  readonly after: string;
}

/** The lines that went and came, each group named in words (AC-U34). */
export function Comparison({ title, before, after }: ComparisonProps) {
  const blocks = useMemo(
    () => compareLines(markDirections(before), markDirections(after)),
    [before, after],
  );
  const isSame = blocks.every((block) => block.kind === "same");
  return (
    <section className="comparison" aria-labelledby="comparison">
      <h3 id="comparison">{title}</h3>
      {isSame ? (
        <p className="quiet">No line is different.</p>
      ) : (
        // The blocks of a comparison never change their places.
        // biome-ignore lint/suspicious/noArrayIndexKey: The place is all that tells them apart.
        blocks.map((block, index) => <Block key={index} block={block} />)
      )}
    </section>
  );
}

function Block({ block: { kind, lines } }: { readonly block: LineBlock }) {
  if (kind === "same") {
    return (
      <p className="quiet">
        {lines.length === 1 ? "1 line is" : `${formatCount(lines.length, "line")} are`} the same
      </p>
    );
  }
  const text = lines.join("\n");
  return (
    <div className={`line-block ${kind}`}>
      <span className={kind === "removed" ? "bad" : "good"}>
        {kind === "removed" ? "Removed" : "Added"}
      </span>
      {kind === "removed" ? <del dir="auto">{text}</del> : <ins dir="auto">{text}</ins>}
    </div>
  );
}
