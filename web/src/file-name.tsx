import { Fragment } from "react";

export interface FileNameProps {
  readonly children: string;
}

/** A word, with the hyphens and underscores after it. */
const PART = /[^-_]+[-_]*|[-_]+/g;

/**
 * The name of a file from outside, never cut, because two names can differ at any place (AC-U161).
 * A browser breaks no line after an underscore by itself.
 */
export function FileName({ children: name }: FileNameProps) {
  return (
    <bdi className="file-name">
      {Array.from(name.matchAll(PART), ({ 0: part, index }) => (
        <Fragment key={index}>
          {index > 0 && <wbr />}
          {part}
        </Fragment>
      ))}
    </bdi>
  );
}
