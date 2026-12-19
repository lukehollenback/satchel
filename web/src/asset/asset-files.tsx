import { type ReactNode, useState } from "react";

import type { AssetDetailsView } from "../../../src/api/contract.ts";
import { Glyph } from "../glyph.tsx";
import { LeavingButton } from "../leaving-button.tsx";
import { formatCount, formatNumber, formatSize, nameOfFile } from "../words.ts";
import { Download } from "./download.tsx";
import { sharedFolder } from "./files.ts";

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

/** The path below the list has the folder that all of them are in. */
export function AssetFiles({ files }: { readonly files: Files }) {
  const { shown, more } = useFirstFiles(files);
  const folder = sharedFolder(files.map(({ path }) => path));
  return (
    <section>
      <h2>
        <Glyph name="file" />
        {formatCount(files.length, "File")}
      </h2>
      <ul className="file-list">
        {shown.map(({ id, path, size, isMissing }) => (
          <li key={id}>
            <bdi title={path}>{path.slice(folder.length)}</bdi>
            <span className="quiet mono">{formatSize(size)}</span>
            {isMissing ? (
              <span className="state no">
                <Glyph name="gone" />
                Missing
              </span>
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
