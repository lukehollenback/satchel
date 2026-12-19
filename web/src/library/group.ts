import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";

import type { NamedGroup } from "../../../src/api/contract.ts";
import { type Address, type Info, type LibraryFilter, withTags } from "../address.ts";
import { go, readCurrentAddress } from "../navigation.tsx";
import { keyOfRead, useRead } from "../queries.ts";

/** What has a name that a person can change. An address has a tag by its name, and the others by id. */
export interface Group {
  readonly kind: "collection" | "vendor" | "tag";
  readonly value: string;
}

const PATHS = { collection: "/collections", vendor: "/vendors", tag: "/tags" } as const;

/** What the library is narrowed by it with. */
const FILTERS = { collection: "collectionId", vendor: "vendorId", tag: "tag" } as const;

/** Where a change of it is sent. */
export const pathOfGroup = ({ kind }: Group, id: string): string => `${PATHS[kind]}/${id}`;

const readingOf = ({
  kind,
  value,
}: Group): readonly [path: string, params: URLSearchParams | undefined] =>
  kind === "tag"
    ? ["/tags/named", new URLSearchParams({ name: value })]
    : [`${PATHS[kind]}/${value}`, undefined];

/** The id of a tag that was read, because only its name is in the address. */
export const idOfTag = (client: QueryClient, name: string): string | undefined =>
  client.getQueryData<NamedGroup>(keyOfRead(...readingOf({ kind: "tag", value: name })))?.id;

/** The panel whose address changed last with the name or the id of what it shows, from and to. */
let followed: readonly [from: string, to: string] | null = null;

/** As `keyOfPanel` says it for an address. */
export const keyOfInfo = ({ kind, value }: Info): string => `${kind}:${value}`;

/** Whether the second one is the first one under its new name, so the panel only goes on. */
export const isSamePanel = (from: string | undefined, to: string | undefined): boolean =>
  from === to || (followed?.[0] === from && followed?.[1] === to);

const replaceIn = (
  values: readonly string[] = [],
  from: string,
  to: string | null,
): readonly string[] => [
  ...new Set(values.flatMap((value) => (value !== from ? [value] : to === null ? [] : [to]))),
];

function followInFilter(filter: LibraryFilter, { kind, value }: Group, to: string | null) {
  const name = FILTERS[kind];
  // An address says nothing about what has no value.
  if (filter[name]?.includes(value) !== true) return filter;
  const values = replaceIn(filter[name], value, to);
  return name === "tag" ? withTags(filter, values) : { ...filter, [name]: values };
}

/**
 * Filters by what became of the group and shows that in the panel, or does neither any longer when
 * that is nothing. Who looks at something else by now stays there (AC-U191).
 */
export function follow(group: Group, to: string | null): void {
  const { info, ...shown } = readCurrentAddress();
  const isShown = info?.kind === group.kind && info.value === group.value;
  if (!isShown && shown.filter[FILTERS[group.kind]]?.includes(group.value) !== true) return;
  const next: Info | undefined = !isShown
    ? info
    : to === null
      ? undefined
      : { ...group, value: to };
  if (isShown && next !== undefined) followed = [keyOfInfo(info), keyOfInfo(next)];
  const address: Address = {
    ...shown,
    ...(next === undefined ? {} : { info: next }),
    filter: followInFilter(shown.filter, group, to),
  };
  go(address, { isReplacing: true });
}

/** Goes on with what became of the group, which is known at once, so its panel stays as it is. */
export function useFollow(group: Group): (left: NamedGroup) => void {
  const client = useQueryClient();
  return (left) => {
    const value = group.kind === "tag" ? left.name : left.id;
    client.setQueryData(keyOfRead(...readingOf({ ...group, value })), left);
    follow(group, value);
  };
}

/** Reads the group, and puts the present name of a tag into an address with a former one (§3.1). */
export function useGroup<T extends NamedGroup>(group: Group) {
  const query = useRead<T>(...readingOf(group));
  const { data } = query;
  const goOn = useFollow(group);
  useEffect(() => {
    if (group.kind === "tag" && data !== undefined && data.name !== group.value) goOn(data);
  });
  return query;
}
