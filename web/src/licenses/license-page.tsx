import "./licenses.css";

import { useState } from "react";

import type { LicenseDetailsView } from "../../../src/api/contract.ts";
import { Link } from "../navigation.tsx";
import { Failed, Loaded, Page } from "../page.tsx";
import { useRead } from "../queries.ts";
import { LicenseView } from "./license-view.tsx";

export function LicensePage({ id }: { readonly id: string }) {
  // A person waits for the end of a visit, so the page follows the library until then (AC-U34).
  const [isFollowing, setIsFollowing] = useState(false);
  const license = useRead<LicenseDetailsView>(`/licenses/${id}`, undefined, {
    isLive: isFollowing,
  });
  const isVisitPending = license.data?.isVisitPending ?? false;
  if (isVisitPending !== isFollowing) setIsFollowing(isVisitPending);
  return (
    <Page title={license.data?.name ?? "License"} className="page license-page">
      <Link to={{ page: "licenses", filter: {} }} className="back">
        ← Licenses
      </Link>
      {/* Beside the last state, because nothing can be done until a new one is there (AC-U71). */}
      {license.data !== undefined && <Failed query={license} />}
      <Loaded query={license}>
        {(data) => <LicenseView license={data} readAt={license.dataUpdatedAt} />}
      </Loaded>
    </Page>
  );
}
