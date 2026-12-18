import { useQuery } from "@tanstack/react-query";
import { useId, useState } from "react";

import { splitPath } from "../../../src/rules/path-parts.ts";
import { readBytes } from "../api.ts";
import { formatCount, formatSize } from "../words.ts";
import { fileAddress, filePath } from "./file-address.ts";
import type { LicenseUse } from "./pack-choices.ts";
import { PlainText } from "./plain-text.tsx";
import { decodePlainText, MAX_TEXT_BYTES } from "./text-file.ts";

type Document = LicenseUse["documents"][number];

/** The kinds of license files and readmes that hold text. The others are for another program. */
const TEXT_EXTENSIONS: ReadonlySet<string> = new Set(["", "txt", "md", "htm", "html"]);

function isText({ path, size }: Document): boolean {
  return TEXT_EXTENSIONS.has(splitPath(path).ext) && size <= MAX_TEXT_BYTES;
}

/** The files that say something about the license of a pack, to be read in place (AC-U74). */
export function DocumentLinks({
  documents,
  moreDocuments,
}: Pick<LicenseUse, "documents" | "moreDocuments">) {
  const id = useId();
  const [openId, setOpenId] = useState<string | null>(null);
  const open = documents.find((file) => file.fileId === openId);
  return (
    <>
      {documents.map((file) => (
        <span key={file.fileId} className="file">
          {isText(file) ? (
            <button
              type="button"
              className="plain unfolds"
              aria-expanded={file === open}
              aria-controls={id}
              dir="auto"
              onClick={() => setOpenId(file === open ? null : file.fileId)}
            >
              {file.path}
            </button>
          ) : (
            <a href={fileAddress(file.fileId)} download dir="auto">
              {file.path}
            </a>
          )}{" "}
          <span className="quiet">{formatSize(file.size)}</span>
        </span>
      ))}
      {moreDocuments > 0 && (
        <span className="quiet">and {formatCount(moreDocuments, "more file")}</span>
      )}
      <div id={id} className="opened" hidden={open === undefined}>
        {open !== undefined && <DocumentText key={open.fileId} file={open} />}
      </div>
    </>
  );
}

function DocumentText({ file: { fileId, path } }: { readonly file: Document }) {
  const { data, error } = useQuery({
    queryKey: [filePath(fileId)],
    queryFn: async ({ signal }) => decodePlainText(await readBytes(filePath(fileId), signal)),
  });
  return (
    <>
      {error !== null && (
        <p className="bad" role="alert">
          {error.message}
        </p>
      )}
      {data === undefined && error === null && <p className="quiet loading">Loading…</p>}
      {data === null && (
        <p>This file holds no plain text. Save it and open it with another program.</p>
      )}
      {typeof data === "string" && <PlainText label={path} text={data} />}
      <a href={fileAddress(fileId)} download>
        Save File
      </a>
    </>
  );
}
