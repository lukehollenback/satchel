import { type RefObject, useEffect, useRef } from "react";

import { inPanel, keyOfPanel, withPanel } from "../address.ts";
import { AssetPanel } from "../asset/asset-panel.tsx";
import { go } from "../navigation.tsx";
import { focusPanel } from "../side-panel.tsx";
import { isInView } from "../use-edit-focus.ts";
import { isFocusLost } from "./focus-back.ts";
import { GroupPanel } from "./group-panel.tsx";
import { LicensePanel } from "./license-panel.tsx";
import { PackPanel } from "./pack-panel.tsx";
import type { ShownPanel } from "./shown-panel.ts";

/** What is open beside the library, of which only one is there (spec §11, AC-U212). */
export function SidePanels({ panel }: { readonly panel: ShownPanel }) {
  const { address, shown, turn = "", question } = panel;
  const inside = inPanel(shown);
  const top = useRef<HTMLDivElement>(null);
  useFocusOfPanel(top, panel);
  const open = {
    ...{ turn, top, unsaved: question },
    onClose: () => go(withPanel(address, undefined)),
  };
  const { filter } = address;
  return (
    <>
      <AssetPanel
        {...open}
        id={inside?.kind === "asset" ? inside.value : undefined}
        address={address}
      />
      {inside?.kind === "pack" && <PackPanel {...open} id={inside.value} filter={filter} />}
      {inside?.kind === "license" && <LicensePanel {...open} id={inside.value} />}
      {(inside?.kind === "collection" || inside?.kind === "vendor" || inside?.kind === "tag") && (
        // The same for all three would keep the sheet, but not say that it is another thing.
        <GroupPanel key={inside.kind} {...open} group={{ ...inside, kind: inside.kind }} />
      )}
    </>
  );
}

/**
 * Moves the focus into a panel that a person opens. A reload opens the same one and leaves the focus
 * alone. That of an asset goes back to its cell (`useFocusBack`), and any other to its button.
 */
function useFocusOfPanel(
  top: RefObject<HTMLElement | null>,
  { shown, turn, question, opener }: ShownPanel,
): void {
  const last = useRef({ shown, turn });
  const isAsked = question !== null;
  useEffect(() => {
    const { current: before } = last;
    last.current = { shown, turn };
    if (turn === before.turn) return;
    if (turn !== undefined) {
      // The question has it already.
      if (!isAsked) focusPanel(top.current);
    } else if (before.shown.asset === undefined) {
      focusOpener(opener.current, keyOfPanel(before.shown));
      // An asset that was closed while something else waited for it has no way back to its cell.
    } else if (document.activeElement === document.body) focusPage();
  }, [top, shown, turn, isAsked, opener]);
}

/**
 * The button that opened the panel, or another one for the same that can be seen. Without any, the
 * page (AC-U194).
 */
function focusOpener(opener: HTMLElement | null, key: string | undefined): void {
  const all = document.querySelectorAll<HTMLElement>("[data-info]");
  const buttons = [...all].filter(({ dataset }) => dataset.info === key);
  const { activeElement: focused } = document;
  // Who went on with something else is not called back.
  if (!isFocusLost() && !buttons.some((button) => button === focused)) return;
  const inView = buttons.filter(isInView);
  const button = inView.find((each) => each === opener) ?? inView[0];
  if (button === undefined) focusPage();
  else button.focus({ preventScroll: true });
}

const focusPage = (): void => document.querySelector("main")?.focus({ preventScroll: true });
