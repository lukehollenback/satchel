import type { LicenseDetailsView } from "../../../src/api/contract.ts";
import { changeField, type EditDraft, newsOf, valueIn } from "../edit-draft.ts";
import { TextRow } from "../edit-form.tsx";
import { markDirections } from "./direction-marks.ts";
import { fieldsOf, LICENSE_FIELDS, type LicenseFields } from "./license-fields.ts";

type Change = (draft: EditDraft<LicenseFields>) => EditDraft<LicenseFields>;

export interface LicenseDetailsProps {
  readonly license: LicenseDetailsView;
  /** What the person typed, or null while the license is only read. */
  readonly draft: EditDraft<LicenseFields> | null;
  readonly onEdit: (change: Change) => void;
  /** When the person goes on from a field. */
  readonly onLeave: () => void;
}

/** What a license says about itself beside its terms, as text or as fields (spec §3.1). */
export function LicenseDetails({ license, draft, onEdit, onLeave }: LicenseDetailsProps) {
  const saved = fieldsOf(license);
  // The name and the address are in the heading of the page already.
  const shown = LICENSE_FIELDS.filter(
    ({ key }) => key !== "name" && key !== "url" && saved[key] !== "",
  );
  if (draft === null && shown.length === 0) return null;
  return (
    <section className="glass card" aria-labelledby="details" onBlur={onLeave}>
      <h2 id="details">Details</h2>
      {draft === null ? (
        <dl className="rows">
          {shown.map(({ key, label }) => (
            <div key={key} className="kv">
              <dt>{label}</dt>
              <dd className="detail" dir="auto">
                {markDirections(saved[key])}
              </dd>
            </div>
          ))}
        </dl>
      ) : (
        <Fields saved={saved} draft={draft} onEdit={onEdit} />
      )}
    </section>
  );
}

interface FieldsProps {
  readonly saved: LicenseFields;
  readonly draft: EditDraft<LicenseFields>;
  readonly onEdit: LicenseDetailsProps["onEdit"];
}

function Fields({ saved, draft, onEdit }: FieldsProps) {
  // That a name is taken is about its field, though the server says it about the whole.
  const refusals: Readonly<Record<string, string | null>> =
    draft.taken === null ? draft.refusals : { name: draft.problem };
  return LICENSE_FIELDS.map(({ key, label, maxLength, isLong = false }) => {
    const news = newsOf(draft, saved, key);
    return (
      <TextRow
        key={key}
        label={label}
        type={key === "url" ? "url" : "text"}
        isRequired={key === "name"}
        isLong={isLong}
        maxLength={maxLength}
        value={valueIn(draft, saved, key)}
        onChange={(value) => onEdit((before) => changeField(before, saved, key, value))}
        problem={refusals[key]}
        now={news === undefined ? undefined : news || "Empty"}
      />
    );
  });
}
