import type { Inbox } from "../../../src/api/contract.ts";
import { Loaded, Page } from "../page.tsx";
import { useRead } from "../queries.ts";
import { RecentActivity } from "./activity.tsx";
import { ItemNotices } from "./item-notice.tsx";
import { Upload } from "./upload.tsx";
import "./inbox.css";

/** The one place for what only a person can do, and what happened lately (spec §11.1). */
export function InboxPage() {
  // It follows the library at once, because an item that is settled must not wait here (spec §11).
  const inbox = useRead<Inbox>("/inbox", undefined, { isLive: true });
  return (
    <Page title="Inbox" className="page inbox">
      <h1>Inbox</h1>
      <Loaded query={inbox}>
        {({ items }) => (
          <div className="glass card">
            <ItemNotices items={items} on={null} />
            {items.length === 0 && <p className="quiet">Nothing to Do</p>}
          </div>
        )}
      </Loaded>
      <Upload />
      <RecentActivity />
    </Page>
  );
}
