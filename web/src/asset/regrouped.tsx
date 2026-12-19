import type { AssetDetailsView, Merged, Remaining } from "../../../src/api/contract.ts";
import type { Address } from "../address.ts";
import { Name } from "../inbox/item-frame.tsx";
import { Link } from "../navigation.tsx";
import { formatCount, KIND_NAMES, STATUS_LABELS } from "../words.ts";

interface Done {
  /** The one that stays, with what is known of it from before. */
  readonly asset: Pick<AssetDetailsView, "id" | "name" | "kind" | "license">;
  /** The ids that are no more. */
  readonly goneIds: readonly string[];
}

export interface SplitDone extends Done {
  readonly type: "split";
  readonly files: number;
  readonly part: { readonly id: string; readonly name: string };
  /** What the asset that stays is now. */
  readonly remaining: Remaining;
}

export interface MergeDone extends Done {
  readonly type: "merge";
  readonly result: Merged;
}

/** What a person has just done with the files of an asset. */
export type Regrouped = SplitDone | MergeDone;

export interface RegroupedNoteProps {
  readonly done: Regrouped;
  readonly address: Address;
}

/** Says what came of a split or a merge, above the asset that stays (AC-U99). */
export function RegroupedNote({ done, address }: RegroupedNoteProps) {
  return (
    <div className="regrouped">
      {done.type === "split" ? (
        <SplitNote {...done} address={address} />
      ) : (
        <MergeNote {...done} address={address} />
      )}
    </div>
  );
}

function SplitNote(props: SplitDone & { readonly address: Address }) {
  const { asset, files, part, remaining, address } = props;
  return (
    <>
      <p>
        {formatCount(files, "file")} {files === 1 ? "was" : "were"} split off into{" "}
        <Link to={{ ...address, asset: part.id }} dir="auto">
          {part.name}
        </Link>
        .
      </p>
      <Renamed asset={asset} remaining={remaining} />
    </>
  );
}

export type RenamedProps = Pick<SplitDone, "asset" | "remaining">;

/** What a split changes at the asset that stays, when it loses its main file (AC-U142). */
export function Renamed({ asset, remaining }: RenamedProps) {
  const isRenamed = remaining.name !== asset.name;
  const hasNewKind = remaining.kind !== asset.kind;
  if (!isRenamed && !hasNewKind) return null;
  return (
    <dl className="rows">
      {isRenamed && (
        <>
          <div className="kv">
            <dt>Old Name</dt>
            <dd dir="auto">{asset.name}</dd>
          </div>
          <div className="kv">
            <dt>New Name</dt>
            <dd dir="auto">{remaining.name}</dd>
          </div>
        </>
      )}
      {hasNewKind && (
        <div className="kv">
          <dt>New Kind</dt>
          <dd>{KIND_NAMES[remaining.kind]}</dd>
        </div>
      )}
    </dl>
  );
}

function MergeNote({
  asset: { name, license },
  goneIds,
  result,
}: MergeDone & { address: Address }) {
  const { dropped, moreDropped, needsReview, needsConfirmation } = result;
  return (
    <>
      <p>
        {formatCount(goneIds.length + 1, "asset")} were merged into <Name>{name}</Name>.
      </p>
      {needsReview && <p>It has to be reviewed again.</p>}
      {needsConfirmation && (
        <p>
          Its license has to be confirmed again.{" "}
          {license !== null && (
            <Link to={{ page: "license", id: license.id, filter: {} }} dir="auto">
              {license.name}
            </Link>
          )}
        </p>
      )}
      {dropped.length > 0 && (
        <>
          <h2>Not Kept</h2>
          <dl className="dropped">
            {dropped.map(({ assetName, field, value }, index) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: The list never changes, and two assets can have the same name.
              <div key={index}>
                <dt>
                  {FIELD_LABELS[field] ?? field} of <Name>{assetName}</Name>
                </dt>
                <dd dir="auto">{VALUE_LABELS[field]?.[value] ?? value}</dd>
              </div>
            ))}
          </dl>
          {moreDropped > 0 && <p>{formatCount(moreDropped, "More Value")}</p>}
        </>
      )}
    </>
  );
}

const FIELD_LABELS: Readonly<Record<string, string>> = {
  name: "Name",
  kind: "Kind",
  description: "Description",
  style: "Style",
  status: "Status",
};

/** The values that are words of Satchel and not of a person. */
const VALUE_LABELS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  kind: KIND_NAMES,
  status: STATUS_LABELS,
};
