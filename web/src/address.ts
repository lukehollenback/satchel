import type { z } from "zod";

import type { facetsQuerySchema } from "../../src/api/contract.ts";
import { ID_PATTERN } from "../../src/rules/ids.ts";
import type { AssetKind } from "../../src/rules/kinds.ts";
import { type Page, readPagePath, writePagePath } from "../../src/rules/page-paths.ts";
import {
  KIND_LABELS,
  LICENSE_STATE_LABELS,
  POLICY_RESULT_LABELS,
  STATUS_LABELS,
  SUBJECT_LABELS,
  type SubjectKind,
} from "./words.ts";

export type { Page };

/** What has an id of its own and can be chosen several times. */
type IdFields = "packId" | "collectionId" | "vendorId" | "licenseId";
type FilterFields = Omit<z.output<typeof facetsQuerySchema>, "tagMode">;

/**
 * What the library is narrowed to, under the names that the API has. Several values of one name are
 * either of them, apart from the tags, and an asset needs all of the names.
 */
export type LibraryFilter = {
  readonly [Name in keyof FilterFields]?: Readonly<NonNullable<FilterFields[Name]>>;
} & {
  /** Without it, an asset needs all of the tags. */
  readonly tagMode?: "any";
};

/** What has an info in the side panel. A tag has its name as `value`, and everything else its id. */
export interface Info {
  readonly kind: "pack" | "collection" | "vendor" | "license" | "tag";
  readonly value: string;
}

/** What the side panel shows: an asset, or the info of something. */
export type InPanel = Info | { readonly kind: "asset"; readonly value: string };

/** What a click narrows the library to. */
export type Narrowing = Info | { readonly kind: "kind"; readonly value: AssetKind };

export interface Address {
  readonly page: Page;
  /** Of the license or the policy. */
  readonly id?: string;
  /** The asset that is open beside the library. */
  readonly asset?: string;
  /** Whose info is open beside the library. An open asset takes its place (AC-U212). */
  readonly info?: Info;
  /** The kind of subject whose notices the Inbox shows. Without it, all of them. */
  readonly about?: SubjectKind;
  /** Empty on every page but the library. */
  readonly filter: LibraryFilter;
}

/** The same for all addresses of one page, whatever it is narrowed to. */
export function nameOfPage({ page, id = "" }: Address): string {
  return `${page} ${id}`;
}

/** What the side panel shows. Only one is open at a time. */
export function inPanel({ asset, info }: Address): InPanel | undefined {
  return asset === undefined ? info : { kind: "asset", value: asset };
}

/** The same as long as the side panel shows the same thing. */
export function keyOfPanel(address: Address): string | undefined {
  const shown = inPanel(address);
  return shown && `${shown.kind}:${shown.value}`;
}

/** The address with this in the side panel, or with none open. */
export function withPanel(address: Address, shown: InPanel | undefined): Address {
  const { asset: _, info: __, ...closed } = address;
  if (shown === undefined) return closed;
  return shown.kind === "asset"
    ? { ...closed, asset: shown.value }
    : { ...closed, info: { kind: shown.kind, value: shown.value } };
}

/**
 * The library narrowed to this as well. It takes the place of other values of its kind, and all else
 * stays: the filter, the search, the policy and what is in the side panel (spec §11).
 */
export function narrowTo({ asset, info, filter }: Address, to: Narrowing): Address {
  const beside = { ...(asset && { asset }), ...(info && { info }) };
  return { page: "library", ...beside, filter: narrowed(filter, to) };
}

/** The library with this pack alone, and its info, which has its notices and its review (AC-U220). */
export function packWithInfo(id: string): Address {
  const info = { kind: "pack", value: id } as const;
  return narrowTo({ page: "library", info, filter: {} }, info);
}

/** The pack that the library shows alone, with all of its assets (AC-U95). */
export function onlyPackOf({ packId = [] }: LibraryFilter): string | null {
  return packId.length === 1 ? (packId[0] ?? null) : null;
}

function narrowed(filter: LibraryFilter, { kind, value }: Narrowing): LibraryFilter {
  switch (kind) {
    case "tag":
      return withTags(filter, [value]);
    case "kind":
      return { ...filter, kind: [value] };
    default:
      return { ...filter, [`${kind}Id`]: [value] };
  }
}

// The server refuses more than these.
const MAX_QUERY = 300;
export const MAX_TAG = 300;
export const MAX_TAGS = 20;
/** Of packs, collections, vendors and licenses, each. */
export const MAX_IDS = 20;

/** Reads an address that anybody may have written. What is not known is left out (spec §11). */
export function readAddress(url: URL): Address {
  const path = readPagePath(url.pathname);
  if (path === null) return { page: "library", filter: {} };
  const { packId, ...place } = path;
  const params = url.searchParams;
  if (place.page === "inbox") {
    const [about] = readChoices(params, "about", SUBJECT_LABELS);
    return { ...place, ...(about === undefined ? {} : { about }), filter: {} };
  }
  if (place.page !== "library") return { ...place, filter: {} };
  const filter = readFilter(params);
  if (packId === undefined) return { ...place, ...readPanel(params), filter };
  // An old link names its pack only once, in its path.
  const info: Info | undefined =
    params.get("info") === "true" ? { kind: "pack", value: packId } : undefined;
  return {
    ...place,
    ...(info === undefined ? {} : { info }),
    ...readPanel(params),
    filter: { ...filter, packId: [packId] },
  };
}

function readPanel(params: URLSearchParams): Pick<Address, "asset" | "info"> {
  const [asset] = readIds(params, "asset");
  if (asset !== undefined) return { asset };
  const info = readInfo(params.get("info") ?? "");
  return info === undefined ? {} : { info };
}

/** Reads `<kind>:<value>`. A tag can have a colon in its name. */
function readInfo(text: string): Info | undefined {
  const at = text.indexOf(":");
  const [kind, value] = [text.slice(0, at), text.slice(at + 1)];
  if (kind === "tag") return value === "" || value.length > MAX_TAG ? undefined : { kind, value };
  const isKnown =
    kind === "pack" || kind === "collection" || kind === "vendor" || kind === "license";
  return isKnown && ID_PATTERN.test(value) ? { kind, value } : undefined;
}

/** The shortest form, which `readAddress` reads back to the same. */
export function writeAddress(address: Address): string {
  const { page, id, asset, info, about, filter } = address;
  const path = writePagePath(id === undefined ? { page } : { page, id });
  const params = filterParams(filter);
  if (asset !== undefined) params.append("asset", asset);
  else if (info !== undefined) params.append("info", `${info.kind}:${info.value}`);
  if (about !== undefined) params.append("about", about);
  return params.size === 0 ? path : `${path}?${params}`;
}

/** The filter as the API and an address have it. */
export function filterParams(filter: LibraryFilter): URLSearchParams {
  const params = new URLSearchParams();
  if (filter.query) params.append("query", filter.query);
  for (const name of [
    "kind",
    "packId",
    "collectionId",
    "vendorId",
    "licenseId",
    "tag",
    "tagMode",
    "licenseState",
    "status",
  ] as const) {
    for (const value of [filter[name] ?? []].flat()) params.append(name, value);
  }
  const { policy, policyResult } = filter;
  if (policy !== undefined) {
    params.append("policy", policy);
    if (policyResult !== undefined) params.append("policyResult", policyResult);
  }
  return params;
}

/** The policy alone, for one pack or one asset, which then say what it makes of them. */
export function policyParams({ policy }: LibraryFilter): URLSearchParams {
  return filterParams(policy === undefined ? {} : { policy });
}

/** Whether something is left out. A policy only marks what it blocks. */
export function isNarrowed(filter: LibraryFilter): boolean {
  const params = filterParams(filter);
  params.delete("policy");
  return params.size > 0;
}

/** What is left after "Clear" (AC-U192). */
export function clearFilter(filter: LibraryFilter): LibraryFilter {
  return withPolicy({}, filter.policy);
}

/** The filter with this policy or without one. What it allows and blocks can be another thing now. */
export function withPolicy(filter: LibraryFilter, policy: string | undefined): LibraryFilter {
  const { policy: _, policyResult, ...others } = filter;
  if (policy === undefined) return others;
  return { ...others, policy, ...(policyResult === undefined ? {} : { policyResult }) };
}

/** What can be chosen several times. */
type ListName = IdFields | "kind" | "licenseState" | "status";

/** The filter with this choice, or without it when it has it already. */
export function toggle<N extends ListName>(
  filter: LibraryFilter,
  name: N,
  value: NonNullable<LibraryFilter[N]>[number],
): LibraryFilter {
  const chosen: readonly string[] = filter[name] ?? [];
  const next = chosen.includes(value) ? chosen.filter((one) => one !== value) : [...chosen, value];
  return { ...filter, [name]: next };
}

/** The filter with these tags. With one tag, all and any are the same. */
export function withTags(filter: LibraryFilter, tag: readonly string[]): LibraryFilter {
  const { tagMode, ...others } = filter;
  return { ...others, ...(tagMode !== undefined && tag.length > 1 ? { tagMode } : {}), tag };
}

function readFilter(params: URLSearchParams): LibraryFilter {
  const query = params.get("query")?.slice(0, MAX_QUERY);
  const kind = readChoices(params, "kind", KIND_LABELS);
  const [packId, collectionId, vendorId, licenseId] = (
    ["packId", "collectionId", "vendorId", "licenseId"] as const
  ).map((name) => readIds(params, name));
  const tag = [...new Set(params.getAll("tag"))]
    .filter((value) => value !== "" && value.length <= MAX_TAG)
    .slice(0, MAX_TAGS);
  const licenseState = readChoices(params, "licenseState", LICENSE_STATE_LABELS);
  const status = readChoices(params, "status", STATUS_LABELS);
  const [policy] = readIds(params, "policy");
  const [policyResult] = readChoices(params, "policyResult", POLICY_RESULT_LABELS);
  return {
    ...(query ? { query } : {}),
    ...(kind.length > 0 ? { kind } : {}),
    ...(packId?.length ? { packId } : {}),
    ...(collectionId?.length ? { collectionId } : {}),
    ...(vendorId?.length ? { vendorId } : {}),
    ...(licenseId?.length ? { licenseId } : {}),
    ...(tag.length > 0 ? { tag } : {}),
    ...(params.get("tagMode") === "any" ? { tagMode: "any" } : {}),
    ...(licenseState.length > 0 ? { licenseState } : {}),
    ...(status.length > 0 ? { status } : {}),
    ...(policy === undefined ? {} : { policy }),
    ...(policy === undefined || policyResult === undefined ? {} : { policyResult }),
  };
}

function readIds(params: URLSearchParams, name: string): readonly string[] {
  const values = new Set(params.getAll(name));
  return [...values].filter((value) => ID_PATTERN.test(value)).slice(0, MAX_IDS);
}

/** The values that are among the labels, each once. */
function readChoices<T extends string>(
  params: URLSearchParams,
  name: string,
  labels: Readonly<Record<T, string>>,
): readonly T[] {
  const isChoice = (value: string): value is T => Object.hasOwn(labels, value);
  return [...new Set(params.getAll(name))].filter(isChoice);
}
