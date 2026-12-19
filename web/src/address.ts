import type { z } from "zod";

import type { facetsQuerySchema } from "../../src/api/contract.ts";
import { ID_PATTERN } from "../../src/rules/ids.ts";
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

type FilterFields = Omit<z.output<typeof facetsQuerySchema>, "packId" | "tagMode">;

/** What the library or a pack is narrowed to, under the names that the API has. */
export type LibraryFilter = {
  readonly [Name in keyof FilterFields]?: Readonly<NonNullable<FilterFields[Name]>>;
} & {
  /** Without it, an asset needs all of the tags. */
  readonly tagMode?: "any";
};

export interface Address {
  readonly page: Page;
  /** Of the pack, the license or the policy. */
  readonly id?: string;
  /** The asset that is open beside the library or a pack. */
  readonly asset?: string;
  /** Whether the panel of the pack is open. An open asset takes its place (AC-U212). */
  readonly info?: true;
  /** Whether that panel has the form of the pack, with the info below it or without (AC-U213). */
  readonly edit?: true;
  /** The kind of subject whose notices the Inbox shows. Without it, all of them. */
  readonly about?: SubjectKind;
  /** Empty on every page but the library and a pack. */
  readonly filter: LibraryFilter;
}

/** The same for all addresses of one page, whatever it is narrowed to. */
export function nameOfPage({ page, id = "" }: Address): string {
  return `${page} ${id}`;
}

/** The id of what the panel beside the library or a pack shows. Only one is open at a time. */
export function idInPanel({ id, asset, info, edit }: Address): string | undefined {
  return asset ?? (info || edit ? id : undefined);
}

/** The address with this in the panel, the pack itself or an asset. Without an id, none is open. */
export function withPanel(address: Address, id: string | undefined): Address {
  const { asset: _, info: __, edit: ___, ...closed } = address;
  if (id === undefined) return closed;
  return id === address.id ? { ...closed, info: true } : { ...closed, asset: id };
}

// The server refuses more than these.
const MAX_QUERY = 300;
export const MAX_TAG = 300;
export const MAX_TAGS = 20;

/** Reads an address that anybody may have written. What is not known is left out (spec §11). */
export function readAddress(url: URL): Address {
  const path = readPagePath(url.pathname);
  if (path === null) return { page: "library", filter: {} };
  if (path.page === "inbox") {
    const [about] = readChoices(url.searchParams, "about", SUBJECT_LABELS);
    return { ...path, ...(about === undefined ? {} : { about }), filter: {} };
  }
  if (path.page !== "library" && path.page !== "pack") return { ...path, filter: {} };
  const asset = readId(url.searchParams, "asset");
  const isOfPack = path.page === "pack" && asset === undefined;
  const has = (name: string): boolean => isOfPack && url.searchParams.get(name) === "true";
  return {
    ...path,
    ...(asset === undefined ? {} : { asset }),
    ...(has("info") ? { info: true } : {}),
    ...(has("edit") ? { edit: true } : {}),
    filter: readFilter(url.searchParams),
  };
}

/** The shortest form, which `readAddress` reads back to the same. */
export function writeAddress(address: Address): string {
  const { page, id, asset, info, edit, about, filter } = address;
  const path = writePagePath(id === undefined ? { page } : { page, id });
  const params = filterParams(filter);
  if (asset !== undefined) params.append("asset", asset);
  else {
    if (info) params.append("info", "true");
    if (edit) params.append("edit", "true");
  }
  if (about !== undefined) params.append("about", about);
  return params.size === 0 ? path : `${path}?${params}`;
}

/** The filter as the API and an address have it. */
export function filterParams(filter: LibraryFilter): URLSearchParams {
  const params = new URLSearchParams();
  if (filter.query) params.append("query", filter.query);
  for (const name of [
    "kind",
    "collectionId",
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

/** The filter with these tags. With one tag, all and any are the same. */
export function withTags(filter: LibraryFilter, tag: readonly string[]): LibraryFilter {
  const { tagMode, ...others } = filter;
  return { ...others, ...(tagMode !== undefined && tag.length > 1 ? { tagMode } : {}), tag };
}

function readFilter(params: URLSearchParams): LibraryFilter {
  const query = params.get("query")?.slice(0, MAX_QUERY);
  const kind = readChoices(params, "kind", KIND_LABELS);
  const collectionId = readId(params, "collectionId");
  const tag = [...new Set(params.getAll("tag"))]
    .filter((value) => value !== "" && value.length <= MAX_TAG)
    .slice(0, MAX_TAGS);
  const licenseState = readChoices(params, "licenseState", LICENSE_STATE_LABELS);
  const status = readChoices(params, "status", STATUS_LABELS);
  const policy = readId(params, "policy");
  const [policyResult] = readChoices(params, "policyResult", POLICY_RESULT_LABELS);
  return {
    ...(query ? { query } : {}),
    ...(kind.length > 0 ? { kind } : {}),
    ...(collectionId === undefined ? {} : { collectionId }),
    ...(tag.length > 0 ? { tag } : {}),
    ...(params.get("tagMode") === "any" ? { tagMode: "any" } : {}),
    ...(licenseState.length > 0 ? { licenseState } : {}),
    ...(status.length > 0 ? { status } : {}),
    ...(policy === undefined ? {} : { policy }),
    ...(policy === undefined || policyResult === undefined ? {} : { policyResult }),
  };
}

function readId(params: URLSearchParams, name: string): string | undefined {
  const value = params.get(name);
  return value !== null && ID_PATTERN.test(value) ? value : undefined;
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
