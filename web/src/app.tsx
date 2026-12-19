import { useEffect, useRef } from "react";

import { type Address, nameOfPage } from "./address.ts";
import { Header } from "./header.tsx";
import { IconsPage } from "./icons-page.tsx";
import { InboxPage } from "./inbox/inbox-page.tsx";
import { LibraryPage } from "./library/library-page.tsx";
import { PackPage } from "./library/pack-page.tsx";
import { LicensePage } from "./licenses/license-page.tsx";
import { LicensesPage } from "./licenses/licenses-page.tsx";
import { useRecovery } from "./live.ts";
import { Login } from "./login.tsx";
import { useAddress } from "./navigation.tsx";
import { NewPolicyPage, PolicyPage } from "./policies/policy-page.tsx";
import { SettingsPage } from "./settings-page.tsx";
import { StatusLine } from "./status-line.tsx";

export function App() {
  const address = useAddress();
  useRecovery();
  useFocusOnPage(nameOfPage(address));
  return (
    <>
      <Header address={address} />
      <StatusLine />
      <PageAt address={address} />
      <Login />
    </>
  );
}

function PageAt({ address }: { readonly address: Address }) {
  const { page, id = "" } = address;
  switch (page) {
    case "library":
      return <LibraryPage address={address} />;
    case "pack":
      return <PackPage key={id} id={id} address={address} />;
    case "inbox":
      return <InboxPage address={address} />;
    case "licenses":
      return <LicensesPage />;
    case "license":
      return <LicensePage key={id} id={id} />;
    case "new-policy":
      return <NewPolicyPage />;
    case "policy":
      return <PolicyPage key={id} id={id} />;
    case "settings":
      return <SettingsPage />;
    case "icons":
      return <IconsPage />;
  }
}

/** A link that is followed leaves the focus behind, so it goes on at the start of the new page. */
function useFocusOnPage(page: string): void {
  const shown = useRef(page);
  useEffect(() => {
    if (shown.current === page) return;
    shown.current = page;
    // Typing in the search opens the library, and must go on.
    if (document.activeElement instanceof HTMLInputElement) return;
    document.querySelector("main")?.focus();
  }, [page]);
}
