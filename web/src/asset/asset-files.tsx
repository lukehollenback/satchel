import { useState } from "react";

import type { AssetDetailsView } from "../../../src/api/contract.ts";
import { formatCount, formatNumber, formatSize, nameOfFile } from "../words.ts";
import { Download } from "./download.tsx";

/** An animation can have hundreds of frames, and an agent may put thousands into one asset. */
const SHOWN_AT_FIRST = 50;

export function AssetFiles({ files }: Pick<AssetDetailsView, "files">) {
  const [isWhole, setIsWhole] = useState(false);
  const shown = isWhole ? files : files.slice(0, SHOWN_AT_FIRST);
  return (
    <section>
      <h2>{formatCount(files.length, "File")}</h2>
      <ul className="files">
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
      {shown.length < files.length && (
        <button type="button" className="plain" onClick={() => setIsWhole(true)}>
          Show All {formatNumber(files.length)} Files
        </button>
      )}
    </section>
  );
}
