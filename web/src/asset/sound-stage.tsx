import { useQuery } from "@tanstack/react-query";
import { useEffect, useEffectEvent, useState } from "react";

import type { AssetDetailsView } from "../../../src/api/contract.ts";
import { tryFile } from "../api.ts";
import { Glyph } from "../glyph.tsx";
import { fileAddress, filePath } from "../licenses/file-address.ts";
import { FILE_GONE } from "./files.ts";
import { Unseen } from "./stage-frame.tsx";

export interface SoundStageProps {
  readonly asset: AssetDetailsView;
  readonly file: AssetDetailsView["files"][number];
}

/** A sound with the controls of the browser (AC-U98). */
export function SoundStage({ asset, file }: SoundStageProps) {
  const [attempt, setAttempt] = useState(0);
  if (file.isMissing) return <Unseen kind={asset.kind}>{FILE_GONE}</Unseen>;
  return (
    <Player
      key={attempt}
      asset={asset}
      file={file}
      attempt={attempt}
      onReadable={() => setAttempt(attempt + 1)}
    />
  );
}

interface PlayerProps extends SoundStageProps {
  readonly attempt: number;
  /** What kept the file from being read has passed, so it can be played now. */
  readonly onReadable: () => void;
}

function Player({ asset: { kind, name }, file, attempt, onReadable }: PlayerProps) {
  const [hasFailed, setHasFailed] = useState(false);
  // The browser does not say why it failed. Satchel does, and after a login it is asked again.
  const { error, isSuccess, errorUpdateCount } = useQuery({
    queryKey: [filePath(file.id), "sound", attempt],
    queryFn: async ({ signal }) => {
      await tryFile(filePath(file.id), signal);
      return true;
    },
    enabled: hasFailed,
    meta: { isFixed: true },
    gcTime: 0,
  });
  const hasPassed = isSuccess && errorUpdateCount > 0;
  const tellReadable = useEffectEvent(onReadable);
  useEffect(() => {
    if (hasPassed) tellReadable();
  }, [hasPassed]);

  if (error !== null) return <Unseen kind={kind}>{error.message}</Unseen>;
  if (isSuccess) return <Unseen kind={kind}>This browser cannot play the file.</Unseen>;
  return (
    <div className="stage sound">
      <Glyph name={kind} size={48} />
      {/* biome-ignore lint/a11y/useMediaCaption: A sound of a pack comes without any text. */}
      <audio
        controls
        preload="metadata"
        aria-label={name}
        src={fileAddress(file.id)}
        onError={() => setHasFailed(true)}
      />
    </div>
  );
}
