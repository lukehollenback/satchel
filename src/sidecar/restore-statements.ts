import type { PackRecord, TagRecord, ValueRecord } from "../query/pack-record.ts";
import { compareText } from "../rules/path-parts.ts";
import { foldName } from "../rules/words.ts";
import { type Described, provenanceOf } from "./references.ts";
import {
  SIDECAR_FIELDS,
  type Sidecar,
  type SidecarAsset,
  type SidecarField,
  type SidecarPack,
  type SidecarProvenance,
} from "./schema.ts";

/** What a sidecar says about the values of a pack or an asset, and who said it. */
export class Statements {
  readonly #sidecar: Sidecar;
  /** When a value was written that has no date. */
  readonly #now: string;
  readonly #records = new Map<unknown, ValueRecord>();

  constructor(sidecar: Sidecar, now: string) {
    this.#sidecar = sidecar;
    this.#now = now;
  }

  /** Whether the sidecar has all that there is about the pack. */
  get isComplete(): boolean {
    return this.#sidecar.complete === true;
  }

  /** A complete sidecar leaves out only what is empty. Any other one has to name the field. */
  isEmptied(described: Described & Partial<Record<SidecarField, unknown>>, field: SidecarField) {
    if (isStated(described[field])) return false;
    return this.isComplete || described.field_provenance?.[field] != null;
  }

  valuesOf(
    described: SidecarPack | SidecarAsset,
    before: PackRecord["values"],
  ): Record<string, string | null> {
    const given = described as Described & Partial<Record<SidecarField, string | null>>;
    return Object.fromEntries(
      Object.entries(before).map(([key, value]) => {
        const field = key as SidecarField;
        if (isStated(given[field])) return [field, given[field] ?? null];
        // These are never empty.
        if (REQUIRED.has(field)) return [field, value];
        return [field, this.isEmptied(given, field) ? null : value];
      }),
    );
  }

  tagsOf(
    described: Described & Pick<SidecarAsset, "tags" | "tag_sources">,
    before: readonly TagRecord[],
  ): readonly TagRecord[] {
    if (!isStated(described.tags)) return this.isEmptied(described, "tags") ? [] : before;
    const usual = provenanceOf(this.#sidecar, described, "tags");
    const { source, confidence = null } = usual ?? { source: "importer" };
    const others = new Map(described.tag_sources?.map((tag) => [foldName(tag.tag), tag]));
    return (described.tags ?? [])
      .map((name): TagRecord => {
        const other = others.get(foldName(name));
        return other
          ? { name, source: other.source, confidence: other.confidence ?? null }
          : { name, source, confidence };
      })
      .sort((a, b) => compareText(a.name, b.name));
  }

  /** `before` is what is recorded now. What the sidecar leaves out stays. */
  provenanceOf(
    described: SidecarPack | SidecarAsset,
    before: PackRecord["provenance"],
  ): PackRecord["provenance"] {
    const given = described as Described & Partial<Record<SidecarField, unknown>>;
    const records = new Map<string, ValueRecord>();
    // In the order in which they are read again.
    for (const name of [...new Set([...SIDECAR_FIELDS, ...before.keys()])].sort()) {
      const was = before.get(name);
      const field = name as SidecarField;
      const hasValue = isStated(given[field]);
      // Nobody says who chose the tags or the main file, unless the sidecar names them.
      const isSaid = hasValue && field !== "tags" && field !== "primary_file";
      if (isSaid || given.field_provenance?.[field] !== undefined) {
        const record = this.originOf(given, field, was);
        if (record) records.set(field, record);
      } else if (was && !hasValue && !this.isEmptied(given, field)) {
        records.set(field, was);
      }
    }
    return records;
  }

  /**
   * Who wrote a field, or null when the sidecar says that nobody knows. A date that it does not
   * give is that of the same record in the library, or else now.
   */
  originOf(described: Described, field: SidecarField, was?: ValueRecord): ValueRecord | null {
    const says = provenanceOf(this.#sidecar, described, field);
    if (!says) return null;
    if (was && isSameButForDates(says, was)) return was;
    const known = this.#records.get(says);
    if (known) return known;
    const at = (time: string | null | undefined): string =>
      time ? new Date(time).toISOString() : this.#now;
    const record = {
      source: says.source,
      actor: says.actor,
      confidence: says.confidence ?? null,
      evidence: says.evidence || null,
      setAt: at(says.set_at),
      acceptedAt: says.accepted ? at(says.accepted_at) : null,
    };
    this.#records.set(says, record);
    return record;
  }
}

/** Whether a record is what the sidecar says, as far as it says anything. */
function isSameButForDates(says: SidecarProvenance, was: ValueRecord): boolean {
  const isSameTime = (time: string | null | undefined, at: string | null): boolean =>
    !time || (at !== null && Date.parse(time) === Date.parse(at));
  return (
    says.source === was.source &&
    says.actor === was.actor &&
    (says.confidence ?? null) === was.confidence &&
    (says.evidence || null) === was.evidence &&
    (says.accepted === true) === (was.acceptedAt !== null) &&
    isSameTime(says.set_at, was.setAt) &&
    (!says.accepted || isSameTime(says.accepted_at, was.acceptedAt))
  );
}

const REQUIRED: ReadonlySet<SidecarField> = new Set(["name", "kind", "status"]);

/** A value that is null, empty or absent says nothing (spec §6). */
export const isStated = (value: unknown): boolean =>
  Array.isArray(value) ? value.length > 0 : value != null && value !== "";
