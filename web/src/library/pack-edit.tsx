import type { Created, PackDetailsView } from "../../../src/api/contract.ts";
import { MAX_LABEL, MAX_PROSE } from "../../../src/rules/value-fields.ts";
import { sendJson } from "../api.ts";
import { type CommonForm, fieldsToSend, stateOf } from "../common-form.ts";
import { EditForm, TextRow } from "../edit-form.tsx";
import { LicenseRow, StateRow, TagsRow } from "../edit-rows.tsx";
import { useEdit } from "../use-edit.ts";
import { useOffers } from "../use-offers.ts";

const MAX_ADDRESS = 2048;

/** The fields of a pack that a person can edit (spec §3.1), with an empty text for none. */
interface PackForm extends CommonForm {
  readonly name: string;
  readonly vendor: string;
  readonly collection: string;
  readonly sourceUrl: string;
  readonly version: string;
  readonly description: string;
}

function formOf(pack: PackDetailsView): PackForm {
  const { name, vendor, collection, sourceUrl, version, description, license } = pack;
  return {
    name,
    vendor: vendor ?? "",
    collection: collection?.name ?? "",
    sourceUrl: sourceUrl ?? "",
    version: version ?? "",
    description: description ?? "",
    licenseId: license?.id ?? "",
    tags: pack.tags.map((tag) => tag.name),
    state: stateOf(pack.status),
  };
}

/** Everything about a pack that a person can change, as fields (spec §3.1, AC-U175). */
export function PackEdit({ pack }: { readonly pack: PackDetailsView }) {
  const { id, assets, license, status } = pack;
  const edit = useEdit<PackForm>({
    id,
    saved: formOf(pack),
    revision: pack.editRevision,
    send: (changed, revision) =>
      sendJson<Created>("PATCH", `/packs/${id}`, { revision, fields: fieldsToSend(changed) }),
  });
  const { field } = edit;
  const vendor = field("vendor");
  const vendors = useOffers("vendor", vendor.value);
  const collection = field("collection");
  const collections = useOffers("collection", collection.value);
  return (
    <div className="glass card edit-card">
      <EditForm
        label="Edit Pack"
        problem={edit.problem}
        isSaving={edit.isSaving}
        onSave={edit.save}
        onCancel={edit.cancel}
      >
        <TextRow label="Name" maxLength={MAX_LABEL} isRequired {...field("name")} />
        <TextRow label="Vendor" maxLength={MAX_LABEL} offers={vendors} {...vendor} />
        <TextRow label="Collection" maxLength={MAX_LABEL} offers={collections} {...collection} />
        <TextRow label="Source" type="url" maxLength={MAX_ADDRESS} {...field("sourceUrl")} />
        <TextRow label="Version" maxLength={MAX_LABEL} {...field("version")} />
        <LicenseRow license={license} none="No License" read={(say) => field("licenseId", say)} />
        <TagsRow read={(say) => field("tags", say)} />
        <TextRow label="Description" maxLength={MAX_PROSE} isLong {...field("description")} />
        {/* Ignored assets do not count. A pack without any has nothing to set aside. */}
        {(assets > 0 || status === "ignored") && (
          <StateRow status={status} read={(say) => field("state", say)} />
        )}
      </EditForm>
    </div>
  );
}
