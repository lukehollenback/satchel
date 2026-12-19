import { Glyph } from "../glyph.tsx";
import { fileAddress } from "../licenses/file-address.ts";

export interface DownloadProps {
  readonly fileId: string;
  /** What the file is called on the disk of the person. */
  readonly name: string;
}

/** A file of a pack is only ever saved and never opened as a page (AC-U92). */
export function Download({ fileId, name }: DownloadProps) {
  return (
    <a
      href={fileAddress(fileId)}
      download={name}
      className="round"
      aria-label={`Download ${name}`}
      title="Download"
    >
      <Glyph name="download" />
    </a>
  );
}
