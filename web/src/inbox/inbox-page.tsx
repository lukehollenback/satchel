import { type ReactNode, useId, useState } from "react";

import type { Inbox, InboxItemView } from "../../../src/api/contract.ts";
import { Loaded, Page } from "../page.tsx";
import { useRead } from "../queries.ts";
import { formatCount } from "../words.ts";
import { RecentActivity } from "./activity.tsx";
import type { ChooseItem } from "./choose-license.tsx";
import type { Tell } from "./item-actions.tsx";
import { Item } from "./items.tsx";
import { Upload } from "./upload.tsx";
import "./inbox.css";

const LICENSE_TYPES: ReadonlySet<InboxItemView["type"]> = new Set([
  "confirm-license",
  "choose-license",
  "license-copy",
]);

/** The one place for what only a person can do, and what happened lately (spec §11.1). */
export function InboxPage() {
  // It follows the library at once, because an item that is settled must not wait here (spec §11).
  const inbox = useRead<Inbox>("/inbox", undefined, { isLive: true });
  const [told, setTold] = useState<ReactNode>(null);
  return (
    <Page title="Inbox">
      <h1>Inbox</h1>
      {/* Always there, so that a screen reader says what appears in it. */}
      <p role="status" className="told">
        {told}
      </p>
      <Upload tell={setTold} />
      <Loaded query={inbox}>{({ items }) => <Work items={items} tell={setTold} />}</Loaded>
      <RecentActivity />
    </Page>
  );
}

function Work({ items, tell }: { readonly items: Inbox["items"]; readonly tell: Tell }) {
  const [choosing, setChoosing] = useState<readonly ChooseItem[]>([]);
  const held = new Set(
    items.flatMap((item) => (item.type === "possible-update" ? [item.archiveId] : [])),
  );
  const count = items.filter((item) => item.needsPerson).length;
  const work = keepOpen(items, choosing);

  const show = (item: InboxItemView) => (
    <Item
      key={item.key}
      item={item}
      tell={tell}
      isHeld={item.type === "sidecar" && held.has(item.archiveId)}
      isOpen={choosing.some(({ key }) => key === item.key)}
      onToggle={(isOpen) => {
        if (item.type !== "choose-license") return;
        setChoosing((open) => [
          ...open.filter(({ key }) => key !== item.key),
          ...(isOpen ? [item] : []),
        ]);
      }}
    />
  );
  const isOfLicenses = ({ type }: InboxItemView): boolean => LICENSE_TYPES.has(type);
  return (
    <>
      <p className="quiet">
        {count === 0
          ? "Nothing needs you. New imports and questions will show up here."
          : `${formatCount(count, "thing")} ${count === 1 ? "needs" : "need"} you.`}
      </p>
      <Group title="Licenses">
        {work.filter((item) => item.needsPerson && isOfLicenses(item)).map(show)}
      </Group>
      <Group title="Imports">
        {work.filter((item) => item.needsPerson && !isOfLicenses(item)).map(show)}
      </Group>
      <Group title="When You Have Time">{work.filter((item) => !item.needsPerson).map(show)}</Group>
    </>
  );
}

/** What a person chooses in stays until they close it, also when it was settled elsewhere. */
function keepOpen(
  items: Inbox["items"],
  choosing: readonly ChooseItem[],
): readonly InboxItemView[] {
  const keys = new Set(items.map((item) => item.key));
  const settled = choosing.filter((item) => !keys.has(item.key));
  return [...items, ...settled.map((item) => ({ ...item, packs: [] }))];
}

function Group({ title, children }: { readonly title: string; readonly children: ReactNode[] }) {
  const id = useId();
  if (children.length === 0) return null;
  return (
    <section>
      <h2 id={id}>{title}</h2>
      <ul className="todo" aria-labelledby={id}>
        {children}
      </ul>
    </section>
  );
}
