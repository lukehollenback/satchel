import { useRef } from "react";

import type { Inbox } from "../../../src/api/contract.ts";
import type { Address } from "../address.ts";
import { Glyph } from "../glyph.tsx";
import { useFocusHandedOn } from "../hand-on-focus.ts";
import { go } from "../navigation.tsx";
import { Loaded, Page } from "../page.tsx";
import { useRead } from "../queries.ts";
import { formatNumber, SUBJECT_LABELS, type SubjectKind } from "../words.ts";
import { RecentActivity } from "./activity.tsx";
import { ItemNotices } from "./item-notice.tsx";
import { Upload } from "./upload.tsx";
import "./inbox.css";

const SUBJECTS = Object.keys(SUBJECT_LABELS) as readonly SubjectKind[];

/** The one place for what only a person can do, and what happened lately (spec §11.1). */
export function InboxPage({ address }: { readonly address: Address }) {
  // It follows the library at once, because an item that is settled must not wait here (spec §11).
  const inbox = useRead<Inbox>("/inbox", undefined, { isLive: true });
  const items = inbox.data?.items ?? [];
  // When the last one of a kind is settled, the rest of the work is shown.
  const about = items.some((item) => item.about === address.about) ? address.about : undefined;
  return (
    <Page title="Inbox" className="page inbox">
      <div className="inbox-head">
        <h1>Inbox</h1>
        {items.length > 0 && <Subjects items={items} about={about} />}
      </div>
      <Loaded query={inbox}>
        {() => (
          <div className="glass card">
            <ItemNotices items={items} on={null} about={about} />
            {items.length === 0 && <p className="quiet nothing-to-do">Nothing to Do</p>}
          </div>
        )}
      </Loaded>
      <Upload />
      <RecentActivity />
    </Page>
  );
}

interface SubjectsProps {
  readonly items: Inbox["items"];
  /** The one that is shown, or undefined for all of them. */
  readonly about: SubjectKind | undefined;
}

/** Narrows the list to one kind of subject. A kind without any notice is left out (AC-U168). */
function Subjects({ items, about }: SubjectsProps) {
  const counts = Map.groupBy(items, (item) => item.about);
  return (
    // biome-ignore lint/a11y/useSemanticElements: it is a row of buttons, and no part of a form.
    <div className="segments" role="group" aria-label="Subject">
      <Segment count={items.length} isChosen={about === undefined} />
      {SUBJECTS.filter((kind) => counts.has(kind)).map((kind) => (
        <Segment
          key={kind}
          kind={kind}
          count={counts.get(kind)?.length ?? 0}
          isChosen={about === kind}
        />
      ))}
    </div>
  );
}

interface SegmentProps {
  /** Without it, it is the one for all. */
  readonly kind?: SubjectKind;
  readonly count: number;
  readonly isChosen: boolean;
}

function Segment({ kind, count, isChosen }: SegmentProps) {
  const segment = useRef<HTMLButtonElement>(null);
  useFocusHandedOn(segment);
  return (
    <button
      ref={segment}
      type="button"
      aria-pressed={isChosen}
      onClick={() =>
        go({ page: "inbox", ...(kind === undefined ? {} : { about: kind }), filter: {} })
      }
    >
      {kind !== undefined && <Glyph name={kind} />}
      {kind === undefined ? "All" : SUBJECT_LABELS[kind]} {formatNumber(count)}
    </button>
  );
}
