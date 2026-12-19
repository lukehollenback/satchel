import type {
  Sidecar,
  SidecarAsset,
  SidecarCopy,
  SidecarField,
  SidecarLicense,
  SidecarLicenseDetails,
  SidecarPack,
  SidecarProvenance,
} from "./schema.ts";

// A sidecar says provenances and licenses once, and everything else refers to them (spec §6).

const DEFAULT_PROVENANCE: SidecarProvenance = { source: "importer", actor: "sidecar" };

/** A pack or an entry, as far as its values have a provenance. */
export type Described = Pick<SidecarPack & SidecarAsset, "field_provenance" | "provenance">;

/** Whether the sidecar says that it was made for an archive with other content. */
export function isForOtherArchive(
  { archive }: Pick<Sidecar, "archive">,
  { sha256 }: { readonly sha256: string },
): boolean {
  return Boolean(archive.sha256) && archive.sha256?.toLowerCase() !== sha256;
}

/** The provenance of what names none of its own. */
export function defaultProvenance(sidecar: Pick<Sidecar, "provenance">): SidecarProvenance {
  return sidecar.provenance ?? DEFAULT_PROVENANCE;
}

/** The provenance of a field, or null when the sidecar says that there is no record of it. */
export function provenanceOf(
  sidecar: Pick<Sidecar, "provenance" | "origins">,
  { provenance, field_provenance }: Described,
  field: SidecarField,
): SidecarProvenance | null {
  const number = field_provenance?.[field];
  if (number === null) return null;
  const named = number === undefined ? undefined : sidecar.origins?.[number];
  return named ?? provenance ?? defaultProvenance(sidecar);
}

/** The license in the list of the sidecar that another place there means, by slug or else by name. */
export function findDetails(
  licenses: readonly SidecarLicenseDetails[] | null | undefined,
  { slug, name }: Pick<SidecarLicense, "slug" | "name">,
): SidecarLicenseDetails | undefined {
  return (
    (slug ? licenses?.find((license) => license.slug === slug) : undefined) ??
    licenses?.find((license) => license.name === name && (!slug || !license.slug))
  );
}

/** A license with all that the sidecar says about it. What is said at the place itself counts first. */
export function withDetails(
  licenses: readonly SidecarLicenseDetails[] | null | undefined,
  license: SidecarLicense,
): SidecarLicense {
  const details = findDetails(licenses, license);
  if (!details) return license;
  const own = Object.fromEntries(Object.entries(license).filter(([, value]) => value != null));
  return { ...details, ...own } as SidecarLicense;
}

/** The saved copies of a license, in the order that `confirmed_copy` counts. */
export function copiesOf(
  licenses: readonly SidecarLicenseDetails[] | null | undefined,
  license: SidecarLicense,
): readonly SidecarCopy[] {
  return license.copies ?? findDetails(licenses, license)?.copies ?? [];
}
