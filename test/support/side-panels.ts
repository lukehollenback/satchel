import type { Locator, Page } from "playwright-core";

import { getPack } from "../../src/query/pack-details.ts";
import type { Site } from "./browser.ts";
import { editPackShown } from "./edits.ts";
import { cellOf, openerOf, panelNamed, plainAssets, until } from "./library-page.ts";
import { licenseIdOf, propose } from "./licenses.ts";
import { addPack } from "./searchable-packs.ts";

export type InfoKind = "pack" | "collection" | "vendor" | "tag" | "license";

export const INFO_KINDS: readonly InfoKind[] = ["pack", "collection", "vendor", "tag", "license"];
/** A license is edited on its own page. */
export const FORM_KINDS = ["pack", "collection", "vendor", "tag"] as const;

export const DESKTOP = { width: 1400, height: 900 };
export const PHONE = { width: 390, height: 844 };
export const WINDOWS = [DESKTOP, PHONE];

/** What the pack of `addCastle` is called, and all that it has. */
export const NAMES: Readonly<Record<InfoKind, string>> = {
  pack: "Castle",
  collection: "Rocks",
  vendor: "Stone Works",
  tag: "stone",
  license: "MIT License",
};

/** As an address has them: a tag by its name, and everything else by its id. */
export type InfoValues = Readonly<Record<InfoKind, string>>;

/** A pack that has something of every kind, so that each of them has a panel. */
export async function addCastle(site: Site, count = 30): Promise<InfoValues> {
  const { ctx } = site;
  const pack = await addPack(ctx, NAMES.pack, plainAssets(count), {
    collection: NAMES.collection,
    tags: [NAMES.tag],
  });
  const license = await licenseIdOf(ctx, "mit");
  await propose(ctx, pack, license);
  await editPackShown(ctx, pack, { vendor: NAMES.vendor });
  return valuesOf(site, pack, NAMES.tag);
}

/** The values of all that a pack has now. */
export async function valuesOf(site: Site, pack: string, tag: string): Promise<InfoValues> {
  const { collection, vendor, license } = await getPack(site.ctx, pack);
  return {
    ...{ pack, tag, license: license?.id ?? "" },
    ...{ collection: collection?.id ?? "", vendor: vendor?.id ?? "" },
  };
}

/** The library narrowed to all of them, so that each has its name in the line above the cells. */
export function pathOf(values: InfoValues, more: Readonly<Record<string, string>> = {}): string {
  const { pack, collection, vendor, license, tag } = values;
  const narrowed = { packId: pack, collectionId: collection, vendorId: vendor, licenseId: license };
  return `/?${new URLSearchParams({ ...narrowed, tag, ...more })}`;
}

export const keyOf = (values: InfoValues, kind: InfoKind): string => `${kind}:${values[kind]}`;

const label = (kind: InfoKind): string => kind.charAt(0).toUpperCase() + kind.slice(1);

export const button = (place: Locator, name: string | RegExp): Locator =>
  place.getByRole("button", { name, exact: true });
export const field = (form: Locator, name: string): Locator =>
  form.getByLabel(name, { exact: true });

export const infoPanelOf = (page: Page, kind: InfoKind): Locator => panelNamed(page, label(kind));
export const formIn = (page: Page, kind: InfoKind): Locator =>
  infoPanelOf(page, kind).getByRole("form", { name: `Edit ${label(kind)}`, exact: true });
export const purchaseForm = (page: Page): Locator =>
  infoPanelOf(page, "pack").getByRole("form", { name: "Purchase" });
/** "Edit" beside the name. That of a purchase is further down. */
export const editOf = (page: Page, kind: InfoKind): Locator =>
  button(infoPanelOf(page, kind).locator(".side-top"), "Edit");
export const question = (page: Page): Locator =>
  page.getByRole("region", { name: "Changes Not Saved", exact: true });

export const gone = (place: Locator): Promise<void> => place.waitFor({ state: "detached" });

/** A step back in the history takes the browser a moment longer than the page. */
export const untilInfo = (page: Page, info: string | null): Promise<void> =>
  until(
    async () => new URL(page.url()).searchParams.get("info") === info,
    `the address with the info ${info}`,
  );

export async function openPanel(page: Page, values: InfoValues, kind: InfoKind): Promise<Locator> {
  await openerOf(page, keyOf(values, kind)).click();
  const panel = infoPanelOf(page, kind);
  await panel.getByRole("heading", { level: 1 }).waitFor();
  return panel;
}

export async function closePanel(panel: Locator): Promise<void> {
  await button(panel, "Close").click();
  await gone(panel);
}

/** Opens an asset of the pack beside the list. */
export const openStone = (page: Page, n: number): Promise<void> =>
  cellOf(page, `Stone ${n}`).click();

/** What has a form in a panel: that of a purchase is in the one of its pack. */
export type FormOf = (typeof FORM_KINDS)[number] | "purchase";

export const FORMS: readonly FormOf[] = [...FORM_KINDS, "purchase"];
export const kindOf = (about: FormOf): (typeof FORM_KINDS)[number] =>
  about === "purchase" ? "pack" : about;
export const formOf = (page: Page, about: FormOf): Locator =>
  about === "purchase" ? purchaseForm(page) : formIn(page, about);
/** The field in which the tests type. That of a pack changes none of its names. */
export const typedIn = (page: Page, about: FormOf): Locator =>
  field(
    formOf(page, about),
    about === "purchase" ? "Account" : about === "pack" ? "Version" : "Name",
  );

/** Opens the panel and begins the form in it. */
export async function begin(page: Page, values: InfoValues, about: FormOf): Promise<void> {
  const panel = await openPanel(page, values, kindOf(about));
  if (about === "purchase") {
    await button(panel.locator(".purchase-part"), /^(Edit|Add Purchase)$/).click();
  } else {
    await editOf(page, about).click();
  }
  await formOf(page, about).waitFor();
}
