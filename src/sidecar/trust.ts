import { isDeepStrictEqual } from "node:util";

import type {
  Sidecar,
  SidecarCopy,
  SidecarLicense,
  SidecarLicenseDetails,
  SidecarPack,
  SidecarProvenance,
} from "./schema.ts";

type Maybe<T> = T | null | undefined;

/** Whether the sidecar claims anything that only a person can say (spec §6.4, AC-S22). */
export function claimsAuthority(sidecar: Sidecar): boolean {
  // Whatever is lowered is a claim, so the two can never disagree.
  return !isDeepStrictEqual(capUntrustedClaims(sidecar), sidecar);
}

/**
 * Lowers every claim that only a person can make (spec §6.4, AC-S4). Anyone can write a sidecar,
 * so without a trusted restore it cannot confirm a license, review an asset or protect a field.
 */
export function capUntrustedClaims(sidecar: Sidecar): Sidecar {
  const { licenses, origins, assets } = sidecar;
  return {
    ...sidecar,
    ...capProvenance(sidecar),
    ...(origins && { origins: origins.map(capOrigin) }),
    ...(licenses && { licenses: licenses.map(capCopies) }),
    pack: {
      ...sidecar.pack,
      ...capStatus(sidecar.pack),
      ...capLicense(sidecar.pack),
      ...capTags(sidecar.pack),
    },
    ...(assets && {
      assets: assets.map(({ grouped_by, ...asset }) => ({
        ...asset,
        // Null and absent are the same, and neither says that a person did it.
        ...(grouped_by === null && { grouped_by }),
        ...capStatus(asset),
        ...capLicense(asset),
        ...capTags(asset),
        ...capProvenance(asset),
      })),
    }),
  };
}

function capStatus({ status }: Pick<SidecarPack, "status">): Pick<SidecarPack, "status"> {
  return status === "reviewed" ? { status: "analyzed" } : {};
}

function capLicense({ license }: { license?: Maybe<SidecarLicense> }): {
  license?: SidecarLicense;
} {
  if (!license) return {};
  const { confirmed_copy, ...capped } = capCopies(license);
  return {
    license: {
      ...capped,
      ...(confirmed_copy === null && { confirmed_copy }),
      ...(capped.state === "confirmed" && { state: "proposed" }),
    },
  };
}

/** Where a copy of a text is said to come from cannot be checked, so it comes from the sidecar. */
function capCopies<T extends SidecarLicenseDetails>(license: T): T {
  if (!license.copies) return license;
  const copies = license.copies.map(
    ({ taken_by, ...copy }): SidecarCopy => ({
      ...copy,
      ...(taken_by === null && { taken_by }),
      ...(copy.source && { source: "sidecar" }),
    }),
  );
  return { ...license, copies };
}

function capTags({
  tag_sources: sources,
}: Pick<SidecarPack, "tag_sources">): Pick<SidecarPack, "tag_sources"> {
  if (!sources) return {};
  return {
    tag_sources: sources.map((tag) =>
      tag.source === "human" ? { ...tag, source: "importer" } : tag,
    ),
  };
}

function capProvenance({ provenance }: { provenance?: Maybe<SidecarProvenance> }): {
  provenance?: SidecarProvenance;
} {
  return provenance ? { provenance: capOrigin(provenance) } : {};
}

function capOrigin({ accepted_at, ...origin }: SidecarProvenance): SidecarProvenance {
  return {
    ...origin,
    ...(accepted_at === null && { accepted_at }),
    source: origin.source === "human" ? "importer" : origin.source,
    // An accepted value is protected just like one that a person wrote (spec §3).
    ...(origin.accepted && { accepted: false }),
  };
}
