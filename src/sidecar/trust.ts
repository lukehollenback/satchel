import type { Sidecar, SidecarLicense, SidecarPack, SidecarProvenance } from "./schema.ts";

/**
 * Lowers every claim that only a person can make (spec §6.4, AC-S4). Anyone can write a sidecar,
 * so without a trusted restore it cannot confirm a license, review an asset or protect a field.
 */
export function capUntrustedClaims(sidecar: Sidecar): Sidecar {
  return {
    ...sidecar,
    ...capProvenance(sidecar),
    pack: { ...sidecar.pack, ...capStatus(sidecar.pack), ...capLicense(sidecar.pack) },
    ...(sidecar.assets && {
      assets: sidecar.assets.map((asset) => ({
        ...asset,
        ...capStatus(asset),
        ...capLicense(asset),
        ...capProvenance(asset),
      })),
    }),
  };
}

function capStatus({ status }: Pick<SidecarPack, "status">): Pick<SidecarPack, "status"> {
  return status === "reviewed" ? { status: "analyzed" } : {};
}

function capLicense({ license }: { license?: SidecarLicense | null | undefined }): {
  license?: SidecarLicense;
} {
  return license?.state === "confirmed" ? { license: { ...license, state: "proposed" } } : {};
}

function capProvenance({ provenance }: { provenance?: SidecarProvenance | null | undefined }): {
  provenance?: SidecarProvenance;
} {
  if (!provenance) return {};
  const source = provenance.source === "human" ? "importer" : provenance.source;
  // An accepted value is protected just like one that a person wrote (spec §3).
  return {
    provenance: { ...provenance, source, ...(provenance.accepted && { accepted: false }) },
  };
}
