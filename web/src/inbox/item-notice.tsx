import { type ReactNode, useState } from "react";

import type { DecideRequest, InboxItemView } from "../../../src/api/contract.ts";
import { type Address, packWithInfo, withPanel } from "../address.ts";
import { sendJson } from "../api.ts";
import { FileName } from "../file-name.tsx";
import { Link, useAddress } from "../navigation.tsx";
import { Notice, NoticeList, type NoticeSubject } from "../notice.tsx";
import type { NoticeType } from "../notice-words.ts";
import { reviewPack } from "../review.ts";
import { formatCount, formatNumber, nameOfFile, type SubjectKind } from "../words.ts";
import { ChooseLicense } from "./choose-license.tsx";
import { type ItemAction, type Tell, useItemActions } from "./item-actions.tsx";
import { ActionButton, Name } from "./item-frame.tsx";
import { dismissal } from "./item-requests.ts";
import { licenseChoices } from "./license-choices.ts";
import type { NoticeForm } from "./notice-forms.ts";
import { RestoreNotice } from "./restore-notice.tsx";
import { type OwnSidecar, packRestores } from "./restore-packs.ts";
import { packReviews, ReviewPacks } from "./review-packs.tsx";
import "./item-notice.css";

type ItemOf<T extends InboxItemView["type"]> = Extract<InboxItemView, { readonly type: T }>;

/** Those that open in place to decide about several packs. */
type ItemWithPacks = ItemOf<"choose-license" | "ready-for-review" | "sidecar-claims">;

/** The page that shows the notices. Null is the Inbox. */
export type NoticePage =
  | {
      readonly type: "license";
      readonly id: string;
      /** Leads to where a copy is added. Null in the panel of the license, which leads to its page. */
      readonly onAddCopy: (() => void) | null;
    }
  | {
      readonly type: "pack";
      readonly id: string;
      /** What the page shows of the pack, which is what a review there accepts. */
      readonly reviewRevision: string;
    }
  | { readonly type: "asset"; readonly id: string; readonly packId: string };

export interface ItemNoticesProps {
  /** As the server gave them for this page. */
  readonly items: readonly InboxItemView[];
  readonly on: NoticePage | null;
  /** Shows only those about one kind of subject. `items` still has all of them. */
  readonly about?: SubjectKind | undefined;
  /** Notices that only this page has. They come first in the same list. */
  readonly children?: ReactNode;
}

/**
 * The notices of a page with what a person can do about them, the same in the Inbox and at their
 * subject (spec §11.1, AC-U161). Show it without any items too, because it says what became of the
 * last one, and keeps a license that is being chosen.
 */
export function ItemNotices({ items, on, about, children }: ItemNoticesProps) {
  const [told, setTold] = useState<ReactNode>(null);
  const place = on === null ? "inbox" : `${on.type} ${on.id}`;
  const forms = [
    licenseChoices.useOpen(place),
    packReviews.useOpen(place),
    packRestores.useOpen(place),
  ];
  const held = new Set(
    items.flatMap((item) => (item.type === "possible-update" ? [item.archiveId] : [])),
  );
  const shown = withOpenForms(items, forms).filter(
    (item) => about === undefined || item.about === about,
  );
  return (
    <>
      {/* Always there, so that a screen reader says what appears in it. */}
      <p role="status" className="told">
        {told}
      </p>
      <NoticeList label="Notices">
        {children}
        {shown.map((item) => (
          <ItemNotice
            key={item.key}
            item={item}
            on={on}
            place={place}
            tell={setTold}
            isHeld={item.type === "sidecar" && held.has(item.archiveId)}
          />
        ))}
      </NoticeList>
    </>
  );
}

/** What a person chooses in stays until they close it, also when it was settled elsewhere. */
function withOpenForms(
  items: readonly InboxItemView[],
  forms: readonly ReadonlyMap<string, NoticeForm<ItemWithPacks | OwnSidecar>>[],
): readonly InboxItemView[] {
  const keys = new Set(items.map((item) => item.key));
  const open = forms.flatMap((ofKind) => [...ofKind.values()]);
  const settled = open.flatMap(({ item }) =>
    "type" in item && !keys.has(item.key) ? [{ ...item, packs: [], packCount: 0 }] : [],
  );
  return [...items, ...settled];
}

interface NoticeOf<T extends InboxItemView["type"]> {
  readonly item: ItemOf<T>;
  readonly on: NoticePage | null;
  readonly tell: Tell;
}

interface ItemNoticeProps extends Omit<NoticeOf<never>, "item"> {
  readonly item: InboxItemView;
  readonly place: string;
  /** Whether the archive of a sidecar still waits for a decision of its own. */
  readonly isHeld: boolean;
}

function ItemNotice({ item, on, place, tell, isHeld }: ItemNoticeProps) {
  const props = { on, tell };
  switch (item.type) {
    case "confirm-license":
      return <ConfirmLicense {...props} item={item} />;
    case "choose-license":
      return (
        <ChooseLicense
          item={item}
          place={place}
          onlyPackId={packOf(on)}
          subject={subjectOf(item, on)}
          tell={tell}
        />
      );
    case "license-copy":
      return <LicenseCopy {...props} item={item} />;
    case "possible-update":
      return <PossibleUpdate {...props} item={item} />;
    case "failed-import":
      return <FailedImport {...props} item={item} />;
    case "sidecar":
      return <SidecarProblem {...props} item={item} isHeld={isHeld} />;
    case "sidecar-claims":
      return (
        <RestoreNotice
          item={item}
          place={place}
          subject={on === null ? subjectOf(item, on) : ownPack(item.packs[0], on)}
          isHere={on !== null}
          tell={tell}
        />
      );
    case "file-missing":
      return <FileMissing {...props} item={item} />;
    case "ready-for-review":
      return on === null ? (
        <ReviewPacks item={item} place={place} subject={subjectOf(item, on)} tell={tell} />
      ) : (
        <ReviewPack {...props} item={item} />
      );
  }
}

/** The pack for which a page decides, also when a notice is about several. */
function packOf(on: NoticePage | null): string | null {
  if (on?.type === "pack") return on.id;
  return on?.type === "asset" ? on.packId : null;
}

/** Left out on its own page or panel, and when it is about several that have no name in common. */
function subjectOf(item: InboxItemView, on: NoticePage | null): NoticeSubject | undefined {
  const { about, subject } = item;
  if (subject === null) {
    const vendor = item.type === "choose-license" ? item.vendor : null;
    return vendor === null ? undefined : { glyph: "vendor", name: vendor.name };
  }
  const { id, name, assetKind } = subject;
  if (about === on?.type && id === on.id) return undefined;
  switch (about) {
    case "license":
      return { glyph: about, name, to: { page: about, id, filter: {} } };
    case "pack":
      return { glyph: about, name, to: packWithInfo(id) };
    case "asset": {
      const glyph = assetKind ?? "asset";
      return item.type === "file-missing"
        ? { glyph, name, to: addressOfMissing(item) }
        : { glyph, name };
    }
    case "archive":
      return { glyph: about, name };
  }
}

function ConfirmLicense({ item, on }: NoticeOf<"confirm-license">) {
  // On the page of the license the confirmation is at the bottom (spec §11.1).
  const isHere = on?.type === "license" && on.onAddCopy !== null;
  return (
    <Notice
      type={item.type}
      subject={subjectOf(item, on)}
      fact={formatCount(item.packs, "Pack")}
      actions={isHere ? undefined : <LicenseLink id={item.license.id}>Review</LicenseLink>}
    />
  );
}

function LicenseLink({ id, children }: { readonly id: string; readonly children: string }) {
  return (
    <Link to={{ page: "license", id, filter: {} }} className="act">
      {children}
    </Link>
  );
}

function LicenseCopy({ item, on, tell }: NoticeOf<"license-copy">) {
  const { type, licenseId, name, reason } = item;
  const actions = useItemActions(item, <Phrase start="The notice about" name={name} />, tell);
  return (
    <Notice
      type={type}
      subject={subjectOf(item, on)}
      fact={reason}
      problem={actions.problem}
      actions={
        <>
          {on?.type === "license" && on.onAddCopy !== null ? (
            <button type="button" className="act" onClick={on.onAddCopy}>
              Add Copy
            </button>
          ) : (
            <LicenseLink id={licenseId}>Add Copy</LicenseLink>
          )}
          <ActionButton label="Dismiss" actions={actions} action={dismissal(item)} />
        </>
      }
    />
  );
}

function PossibleUpdate({ item, on, tell }: NoticeOf<"possible-update">) {
  const actions = useItemActions(item, <Name>{item.path}</Name>, tell);
  return (
    <Notice
      type={item.type}
      subject={subjectOf(item, on)}
      fact={<HeldArchive item={item} />}
      problem={actions.problem}
      actions={
        <>
          <ActionButton
            isMain
            label="Import"
            actions={actions}
            action={decision(item, "import", "will be imported.")}
          />
          <ActionButton
            label="Ignore"
            actions={actions}
            action={decision(item, "ignore", "is ignored.")}
          />
        </>
      }
    />
  );
}

/** Several archives can wait for one pack, so each has its name (AC-U38). */
function HeldArchive({ item }: { readonly item: ItemOf<"possible-update"> }) {
  const overlap = describeOverlap(item);
  return (
    <span className="held-archive" title={item.path}>
      <FileName>{nameOfFile(item.path)}</FileName>
      {overlap !== null && <span>{overlap}</span>}
    </span>
  );
}

function describeOverlap({ sameFiles, files }: ItemOf<"possible-update">): string | null {
  if (sameFiles === null || files === null) return null;
  // The name alone can hold an archive too (spec §5.1).
  if (sameFiles === 0) return "Same Name";
  const verb = sameFiles === 1 ? "Matches" : "Match";
  return `${formatNumber(sameFiles)} of ${formatCount(files, "File")} ${verb}`;
}

function FailedImport({ item, on, tell }: NoticeOf<"failed-import">) {
  const { type, path, reason, keptFolders } = item;
  const actions = useItemActions(item, <Name>{path}</Name>, tell);
  return (
    <Notice
      type={type}
      subject={subjectOf(item, on)}
      fact={reason}
      problem={actions.problem}
      actions={
        <>
          <ActionButton
            isMain
            label="Retry"
            actions={actions}
            action={decision(item, "retry", "will be retried.")}
          />
          <ActionButton label="Dismiss" actions={actions} action={dismissal(item)} />
        </>
      }
      form={keptFolders.length > 0 && <KeptFolders folders={keptFolders} />}
    />
  );
}

/** Folders in the library that a person may have used, so no import touches them (spec §5.3). */
function KeptFolders({ folders }: { readonly folders: readonly string[] }) {
  return (
    <details className="notice-more">
      <summary>{formatCount(folders.length, "Folder")} Left in Place</summary>
      <ul>
        {folders.map((folder) => (
          <li key={folder}>
            <Name>{folder}</Name>
          </li>
        ))}
      </ul>
    </details>
  );
}

const SIDECAR_NOTICES = {
  changed: "sidecar-changed",
  invalid: "sidecar-invalid",
  unmatched: "sidecar-unmatched",
} as const satisfies Readonly<Record<ItemOf<"sidecar">["problem"], NoticeType>>;

/** Applying it can help only for an imported archive, and not when it was applied already. */
const SIDECAR_ACTIONS: Readonly<
  Record<ItemOf<"sidecar">["problem"], { readonly label: string; readonly done: string } | null>
> = {
  changed: { label: "Apply", done: "will be applied." },
  invalid: { label: "Retry", done: "will be retried." },
  unmatched: null,
};

interface SidecarProblemProps extends NoticeOf<"sidecar"> {
  readonly isHeld: boolean;
}

function SidecarProblem({ item, on, tell, isHeld }: SidecarProblemProps) {
  const { path, problem, detail, paths } = item;
  const actions = useItemActions(item, <Phrase start="The sidecar of" name={path} />, tell);
  const main = isHeld ? null : SIDECAR_ACTIONS[problem];
  return (
    <Notice
      type={SIDECAR_NOTICES[problem]}
      subject={subjectOf(item, on)}
      fact={paths === null ? detail : formatCount(paths, "Path")}
      problem={actions.problem}
      actions={
        <>
          {main !== null && (
            <ActionButton
              isMain
              label={main.label}
              actions={actions}
              action={decision(item, "apply-sidecar", main.done)}
            />
          )}
          <ActionButton label="Dismiss" actions={actions} action={dismissal(item)} />
        </>
      }
      form={
        paths !== null && (
          <details className="notice-more">
            <summary>Show Paths</summary>
            <p>{detail}</p>
          </details>
        )
      }
    />
  );
}

/** The asset when only one has lost files, and otherwise the pack. */
function addressOfMissing({ about, subject, packId }: ItemOf<"file-missing">): Address {
  const pack = packWithInfo(packId);
  return about === "asset" && subject !== null
    ? withPanel(pack, { kind: "asset", value: subject.id })
    : pack;
}

function FileMissing({ item, on, tell }: NoticeOf<"file-missing">) {
  const subject = subjectOf(item, on);
  const name = item.subject?.name ?? "";
  const actions = useItemActions(item, <Phrase start="The notice about" name={name} />, tell);
  return (
    <Notice
      type={item.type}
      subject={subject}
      fact={formatCount(item.files, "File")}
      problem={actions.problem}
      actions={
        <>
          {/* Without a subject the person is there already. */}
          {subject !== undefined && (
            <Link to={addressOfMissing(item)} className="act">
              Open
            </Link>
          )}
          <ActionButton label="Dismiss" actions={actions} action={dismissal(item)} />
        </>
      }
    />
  );
}

/**
 * In the panel of a pack and of an asset, it is about that pack alone. The panel of an asset does not
 * show the pack, so it only leads to it (AC-U203).
 */
function ReviewPack({ item, on, tell }: NoticeOf<"ready-for-review">) {
  const [pack] = item.packs;
  const actions = useItemActions(item, <Name>{pack?.name ?? ""}</Name>, tell);
  const address = useAddress();
  if (pack === undefined) return null;
  return (
    <Notice
      type={item.type}
      subject={ownPack(pack, on)}
      problem={actions.problem}
      actions={
        <>
          {on?.type === "pack" ? (
            <ActionButton
              isMain
              label="Mark as Reviewed"
              actions={actions}
              action={{
                send: () => reviewPack({ id: pack.id, revision: on.reviewRevision }),
                done: "was marked as reviewed.",
              }}
            />
          ) : (
            <Link to={withPanel(address, { kind: "pack", value: pack.id })} className="act">
              Open
            </Link>
          )}
          {/* Nobody expects to dismiss it for the others too. */}
          {item.packCount === 1 && (
            <ActionButton label="Dismiss" actions={actions} action={dismissal(item)} />
          )}
        </>
      }
    />
  );
}

/** The one pack of a notice about several, for which a panel decides. Left out in its own. */
function ownPack(
  pack: ItemWithPacks["packs"][number] | undefined,
  on: NoticePage | null,
): NoticeSubject | undefined {
  if (pack === undefined || on?.type === "pack") return undefined;
  return { glyph: "pack", name: pack.name, to: packWithInfo(pack.id) };
}

/** The beginning of a sentence about something with a name. */
function Phrase({ start, name }: { readonly start: string; readonly name: string }) {
  return (
    <>
      {start} <Name>{name}</Name>
    </>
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
