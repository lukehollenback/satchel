import { type ReactNode, useState } from "react";

import type { AssetDetailsView } from "../../../src/api/contract.ts";
import { LeavingButton } from "../leaving-button.tsx";
import { formatCount, formatNumber, formatSize, nameOfFile } from "../words.ts";
import { Download } from "./download.tsx";

/** An animation can have hundreds of frames, and an agent may put thousands into one asset. */
const SHOWN_AT_FIRST = 50;

type Files = AssetDetailsView["files"];

/** The files to list at first, and what shows the rest of them. */
export function useFirstFiles(files: Files): { readonly shown: Files; readonly more: ReactNode } {
  const [isWhole, setIsWhole] = useState(false);
  const shown = isWhole ? files : files.slice(0, SHOWN_AT_FIRST);
  const more = shown.length < files.length && (
    <LeavingButton onClick={() => setIsWhole(true)}>
      Show All {formatNumber(files.length)} Files
    </LeavingButton>
  );
  return { shown, more };
}

export function AssetFiles({ files }: { readonly files: Files }) {
  const { shown, more } = useFirstFiles(files);
  return (
    <section>
      <h2>{formatCount(files.length, "File")}</h2>
      <ul className="file-list">
        {shown.map(({ id, path, size, isMissing }) => (
          <li key={id}>
            <bdi>{path}</bdi>
            <span className="quiet">{formatSize(size)}</span>
            {isMissing ? (
              <span className="bad">Gone from the disk</span>
            ) : (
              <Download fileId={id} name={nameOfFile(path)} />
            )}
          </li>
        ))}
      </ul>
      {more}
    </section>
  );
}
