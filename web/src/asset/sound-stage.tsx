import { useState } from "react";

import type { AssetDetailsView } from "../../../src/api/contract.ts";
import { FILE_GONE } from "./files.ts";
import { Unseen } from "./stage-frame.tsx";

export interface SoundStageProps {
  readonly asset: AssetDetailsView;
  readonly file: AssetDetailsView["files"][number];
}

/** A sound with the controls of the browser (AC-U98). */
export function SoundStage({ asset: { kind, name }, file }: SoundStageProps) {
  const [canPlay, setCanPlay] = useState(true);
  if (file.isMissing) return <Unseen kind={kind}>{FILE_GONE}</Unseen>;
  if (!canPlay) return <Unseen kind={kind}>This browser cannot play the file.</Unseen>;
  return (
    <div className="stage sound">
      {/* biome-ignore lint/a11y/useMediaCaption: A sound of a pack comes without any text. */}
      <audio
        controls
        preload="metadata"
        aria-label={name}
        src={`/api/v1/files/${file.id}/content`}
        onError={() => setCanPlay(false)}
      />
    </div>
  );
}
