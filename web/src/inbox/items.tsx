import type { DecideRequest, DismissRequest, InboxItemView } from "../../../src/api/contract.ts";
import { sendJson } from "../api.ts";
import { LicenseStateLabel } from "../license-state.tsx";
import { Link } from "../navigation.tsx";
import { TermFlags } from "../term-flags.tsx";
import { formatCount, formatNumber } from "../words.ts";
import { ChooseLicense } from "./choose-license.tsx";
import { type ItemAction, type Tell, useItemActions } from "./item-actions.tsx";
import { ActionButton, ItemFrame, Name } from "./item-frame.tsx";
import type { LicenseChoice } from "./license-choices.ts";

type ItemOf<T extends InboxItemView["type"]> = Extract<InboxItemView, { readonly type: T }>;

export interface ItemProps<T extends InboxItemView = InboxItemView> {
  readonly item: T;
  readonly tell: Tell;
  /** Whether the archive of a sidecar still waits for a decision of its own. */
  readonly isHeld: boolean;
  /** What the person chose in it so far, when it asks for a license and is open. */
  readonly choice: LicenseChoice | undefined;
}

/** One thing that only a person can do (spec §11.1). */
export function Item(props: ItemProps) {
  const { item, tell, isHeld, choice } = props;
  switch (item.type) {
    case "confirm-license":
      return <ConfirmLicense item={item} />;
    case "choose-license":
      return <ChooseLicense item={item} tell={tell} choice={choice} />;
    case "license-copy":
      return <LicenseCopy item={item} tell={tell} />;
    case "possible-update":
      return <PossibleUpdate item={item} tell={tell} />;
    case "failed-import":
      return <FailedImport item={item} tell={tell} />;
    case "sidecar":
      return <SidecarProblem item={item} tell={tell} isHeld={isHeld} />;
    case "sidecar-claims":
      return <SidecarClaims item={item} tell={tell} />;
    case "file-missing":
      return <FileMissing item={item} tell={tell} />;
    case "ready-for-review":
      return <ReadyForReview item={item} tell={tell} />;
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
      <TermFlags terms={license.terms} />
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
  const { path, packName } = item;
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
            action={decision(item, "import", "will be imported separately.")}
          />
          <ActionButton
            label="Ignore"
            actions={actions}
            action={decision(item, "ignore", "is ignored.")}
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
  const verb = sameFiles === 1 ? "is" : "are";
  return `${formatNumber(sameFiles)} of ${formatCount(files, "file")} ${verb} the same.`;
}

function FailedImport({ item, tell }: DecisionProps<"failed-import">) {
  const { path, reason, keptFolders } = item;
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
            action={decision(item, "retry", "will be tried again.")}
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
  const { path, problem, detail } = item;
  const subject = (
    <>
      The sidecar of <Name>{path}</Name>
    </>
  );
  const actions = useItemActions(item, subject, tell);
  const label = isHeld ? null : SIDECAR_ACTIONS[problem];
  const done = problem === "changed" ? "will be applied." : "will be tried again.";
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
              action={decision(item, "apply-sidecar", done)}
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

function SidecarClaims({ item, tell }: DecisionProps<"sidecar-claims">) {
  const actions = useItemActions(item, "The notice", tell);
  return (
    <ItemFrame
      title="Sidecar Not Trusted"
      problem={actions.problem}
      actions={<ActionButton label="Dismiss" actions={actions} action={dismissal(item)} />}
    >
      <p>{formatCount(item.packs.length, "pack")}</p>
    </ItemFrame>
  );
}

function FileMissing({ item, tell }: DecisionProps<"file-missing">) {
  const { subject, packId, files } = item;
  const name = <Name>{subject?.name ?? ""}</Name>;
  const actions = useItemActions(item, name, tell);
  return (
    <ItemFrame
      title={<>File Missing: {name}</>}
      problem={actions.problem}
      actions={
        <>
          <Link to={{ page: "pack", id: packId, filter: {} }} className="act">
            Open
          </Link>
          <ActionButton label="Dismiss" actions={actions} action={dismissal(item)} />
        </>
      }
    >
      <p>{formatCount(files, "file")}</p>
    </ItemFrame>
  );
}

function ReadyForReview({ item, tell }: DecisionProps<"ready-for-review">) {
  const actions = useItemActions(item, "The review", tell);
  return (
    <ItemFrame
      title="Check names and tags"
      problem={actions.problem}
      actions={
        <>
          <Link to={{ page: "library", filter: { status: ["analyzed"] } }} className="act">
            Browse Packs
          </Link>
          <ActionButton label="Dismiss" actions={actions} action={dismissal(item)} />
        </>
      }
    >
      <p>
        {formatCount(item.packs.length, "pack")} came with names and tags. Search uses them already,
        so this is optional.
      </p>
    </ItemFrame>
  );
}

type Decision = "import" | "ignore" | "retry" | "apply-sidecar";

/** Names what the person saw too, so that nothing settled elsewhere is done over (AC-U60). */
function decision(
  { archiveId, key, fingerprint }: ItemOf<"possible-update" | "failed-import" | "sidecar">,
  name: Decision,
  done: string,
): ItemAction {
  const request: DecideRequest = { item: { key, fingerprint } };
  return { send: () => sendJson("POST", `/archives/${archiveId}/${name}`, request), done };
}

/** Names what the person saw, so that nothing else is dismissed (AC-U9). */
function dismissal({ key, fingerprint }: InboxItemView): ItemAction {
  const request: DismissRequest = { key, fingerprint };
  return {
    send: () => sendJson("POST", "/inbox/dismissals", request),
    done: "was dismissed.",
  };
}
