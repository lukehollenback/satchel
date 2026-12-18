import type { InboxItemView } from "../../../src/api/contract.ts";
import { sendJson } from "../api.ts";
import { LicenseStateLabel } from "../license-state.tsx";
import { Link } from "../navigation.tsx";
import { formatCount, formatNumber } from "../words.ts";
import { ChooseLicense } from "./choose-license.tsx";
import { type ItemAction, type Tell, useItemActions } from "./item-actions.tsx";
import { ActionButton, ItemFrame, Name } from "./item-frame.tsx";
import { TermSummary } from "./term-summary.tsx";

type ItemOf<T extends InboxItemView["type"]> = Extract<InboxItemView, { readonly type: T }>;

export interface ItemProps<T extends InboxItemView = InboxItemView> {
  readonly item: T;
  readonly tell: Tell;
  /** Whether the archive of a sidecar still waits for a decision of its own. */
  readonly isHeld: boolean;
  /** Whether the person is choosing a license in it. */
  readonly isOpen: boolean;
  readonly onToggle: (isOpen: boolean) => void;
}

/** One thing that only a person can do (spec §11.1). */
export function Item(props: ItemProps) {
  const { item, tell, isHeld } = props;
  switch (item.type) {
    case "confirm-license":
      return <ConfirmLicense item={item} />;
    case "choose-license":
      return <ChooseLicense {...props} item={item} />;
    case "license-copy":
      return <LicenseCopy item={item} tell={tell} />;
    case "possible-update":
      return <PossibleUpdate item={item} tell={tell} />;
    case "failed-import":
      return <FailedImport item={item} tell={tell} />;
    case "sidecar":
      return <SidecarProblem item={item} tell={tell} isHeld={isHeld} />;
    case "ready-for-review":
      return <ReadyForReview item={item} />;
  }
}

function ConfirmLicense({ item }: { readonly item: ItemOf<"confirm-license"> }) {
  const { license, packs, onlyPack } = item;
  return (
    <ItemFrame
      title={
        <>
          Confirm <Name>{license.name}</Name>
        </>
      }
      actions={
        <Link to={{ page: "license", id: license.id, filter: {} }} className="act">
          Review License
        </Link>
      }
    >
      <p>
        {onlyPack === null ? (
          `It is not confirmed for ${formatCount(packs, "pack")}. One confirmation can cover all of them.`
        ) : (
          <>
            It is not confirmed for one pack: <Name>{onlyPack}</Name>.
          </>
        )}
      </p>
      <LicenseStateLabel state="proposed" hasCopy={license.hasCopy} />
      <TermSummary terms={license.terms} />
    </ItemFrame>
  );
}

interface DecisionProps<T extends InboxItemView["type"]> {
  readonly item: ItemOf<T>;
  readonly tell: Tell;
}

function LicenseCopy({ item, tell }: DecisionProps<"license-copy">) {
  const { licenseId, name, url, reason } = item;
  const actions = useItemActions(
    item,
    <>
      The copy of <Name>{name}</Name>
    </>,
    tell,
  );
  return (
    <ItemFrame
      title={
        <>
          Save a copy of <Name>{name}</Name>
        </>
      }
      problem={actions.problem}
      actions={
        <>
          <Link to={{ page: "license", id: licenseId, filter: {} }} className="act">
            Add Copy
          </Link>
          <ActionButton label="Dismiss" actions={actions} action={dismissal(item)} />
        </>
      }
    >
      <p>{reason ?? "Satchel has no copy of its text."}</p>
      <p>
        Open the page yourself, then add its text:{" "}
        <a href={url} target="_blank" rel="noreferrer">
          {url}
        </a>
      </p>
    </ItemFrame>
  );
}

function PossibleUpdate({ item, tell }: DecisionProps<"possible-update">) {
  const { archiveId, path, packName } = item;
  const actions = useItemActions(item, <Name>{path}</Name>, tell);
  return (
    <ItemFrame
      title={
        <>
          <Name>{path}</Name> may be an update of <Name>{packName}</Name>
        </>
      }
      problem={actions.problem}
      actions={
        <>
          <ActionButton
            isMain
            label="Import Separately"
            actions={actions}
            action={decision(archiveId, "import", "is imported separately.")}
          />
          <ActionButton
            label="Ignore"
            actions={actions}
            action={decision(archiveId, "ignore", "is ignored.")}
          />
        </>
      }
    >
      <p>{describeOverlap(item)} It waits until you decide.</p>
    </ItemFrame>
  );
}

function describeOverlap({ sameFiles, files }: ItemOf<"possible-update">): string | null {
  if (sameFiles === null || files === null) return null;
  // The name alone can hold an archive too (spec §5.1).
  if (sameFiles === 0) return "It is here because of its name. None of the files are the same.";
  return `${formatNumber(sameFiles)} of ${formatCount(files, "file")} are the same.`;
}

function FailedImport({ item, tell }: DecisionProps<"failed-import">) {
  const { archiveId, path, reason, keptFolders } = item;
  const actions = useItemActions(item, <Name>{path}</Name>, tell);
  return (
    <ItemFrame
      title={
        <>
          <Name>{path}</Name> could not be imported
        </>
      }
      problem={actions.problem}
      actions={
        <>
          <ActionButton
            isMain
            label="Try Again"
            actions={actions}
            action={decision(archiveId, "retry", "is tried again.")}
          />
          <ActionButton label="Dismiss" actions={actions} action={dismissal(item)} />
        </>
      }
    >
      <p>{reason}</p>
      {keptFolders.length > 0 && (
        <>
          <p>These folders in the library were left alone, because somebody may have used them:</p>
          <ul className="paths">
            {keptFolders.map((folder) => (
              <li key={folder}>{folder}</li>
            ))}
          </ul>
        </>
      )}
    </ItemFrame>
  );
}

const SIDECAR_PROBLEMS: Readonly<Record<ItemOf<"sidecar">["problem"], string>> = {
  changed: "changed",
  invalid: "cannot be used",
  unmatched: "has paths that do not fit",
};

/** Applying it can help only for an imported archive, and not when it was applied already. */
const SIDECAR_ACTIONS: Readonly<Record<ItemOf<"sidecar">["problem"], string | null>> = {
  changed: "Apply Sidecar",
  invalid: "Try Again",
  unmatched: null,
};

function SidecarProblem({
  item,
  tell,
  isHeld,
}: DecisionProps<"sidecar"> & Pick<ItemProps, "isHeld">) {
  const { archiveId, path, problem, detail } = item;
  const subject = (
    <>
      The sidecar of <Name>{path}</Name>
    </>
  );
  const actions = useItemActions(item, subject, tell);
  const label = isHeld ? null : SIDECAR_ACTIONS[problem];
  const done = problem === "changed" ? "is applied." : "is tried again.";
  return (
    <ItemFrame
      title={
        <>
          {subject} {SIDECAR_PROBLEMS[problem]}
        </>
      }
      problem={actions.problem}
      actions={
        <>
          {label !== null && (
            <ActionButton
              isMain
              label={label}
              actions={actions}
              action={decision(archiveId, "apply-sidecar", done)}
            />
          )}
          <ActionButton
            isMain={label === null}
            label="Dismiss"
            actions={actions}
            action={dismissal(item)}
          />
        </>
      }
    >
      <p>{detail}</p>
    </ItemFrame>
  );
}

function ReadyForReview({ item: { packs } }: { readonly item: ItemOf<"ready-for-review"> }) {
  return (
    <ItemFrame
      title="Check names and tags"
      actions={
        <Link to={{ page: "library", filter: { status: ["analyzed"] } }} className="act">
          Browse Packs
        </Link>
      }
    >
      <p>
        {formatCount(packs, "pack")} came with names and tags. Search uses them already, so this is
        optional.
      </p>
    </ItemFrame>
  );
}

type Decision = "import" | "ignore" | "retry" | "apply-sidecar";

function decision(archiveId: string, name: Decision, done: string): ItemAction {
  return { send: () => sendJson("POST", `/archives/${archiveId}/${name}`, {}), done };
}

/** Names what the person saw, so that nothing else is dismissed (AC-U9). */
function dismissal({ key, fingerprint }: InboxItemView): ItemAction {
  return {
    send: () => sendJson("POST", "/inbox/dismissals", { key, fingerprint }),
    done: "was dismissed.",
  };
}
