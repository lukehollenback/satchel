import { useEffect, useRef } from "react";

import type { AssetDetailsView, Created, Licenses } from "../../../src/api/contract.ts";
import { MAX_LABEL, MAX_PROSE } from "../../../src/rules/value-fields.ts";
import { sendJson } from "../api.ts";
import { ChipsRow, ChoiceRow, EditForm, TextRow } from "../edit-form.tsx";
import { useRead } from "../queries.ts";
import { type Edit, useEdit } from "../use-edit.ts";
import { useOffers } from "../use-offers.ts";
import { KIND_NAMES, STATUS_LABELS } from "../words.ts";
import { type AssetForm, fieldsToSend, formOf } from "./asset-form.ts";
import { sharedFolder } from "./files.ts";

const KINDS = (Object.keys(KIND_NAMES) as AssetForm["kind"][]).map((value) => ({
  value,
  label: KIND_NAMES[value],
}));

/** Everything about an asset that a person can change, as fields (spec §3.1, AC-U175). */
export function AssetEdit({ asset }: { readonly asset: AssetDetailsView }) {
  const { id, files, status } = asset;
  const edit = useEdit<AssetForm>({
    id,
    saved: formOf(asset),
    revision: asset.editRevision,
    send: (changed, revision) =>
      sendJson<Created>("PATCH", `/assets/${id}`, { revision, fields: fieldsToSend(changed) }),
    // It can go to another asset while the form is open, and then nothing here could change it.
    goneFrom: ({ primaryFileId }) =>
      primaryFileId === undefined || files.some((file) => file.id === primaryFileId)
        ? []
        : ["primaryFileId"],
  });
  const { field } = edit;
  const style = field("style");
  const styles = useOffers("style", style.value);
  const licenses = useLicenses(asset);
  const states = [
    { value: "used", label: STATUS_LABELS[status === "ignored" ? "imported" : status] },
    { value: "ignored", label: STATUS_LABELS.ignored },
  ] as const;
  const folder = sharedFolder(files.map(({ path }) => path));
  const mainFiles = files.map((file) => ({
    value: file.id,
    label: file.path.slice(folder.length),
  }));
  return (
    <EditForm
      label="Edit Asset"
      problem={edit.problem}
      isSaving={edit.isSaving}
      onSave={edit.save}
      onCancel={edit.cancel}
    >
      <TextRow label="Name" maxLength={MAX_LABEL} isRequired {...field("name")} />
      <ChoiceRow label="Kind" choices={KINDS} {...field("kind", (kind) => KIND_NAMES[kind])} />
      <TagsRow edit={edit} />
      <TextRow label="Style" maxLength={MAX_LABEL} offers={styles} {...style} />
      <ChoiceRow
        label="License"
        choices={licenses}
        {...field("licenseId", (value) => labelOf(licenses, value))}
      />
      <TextRow label="Description" maxLength={MAX_PROSE} isLong {...field("description")} />
      {files.length > 1 && (
        <ChoiceRow
          label="Main File"
          choices={mainFiles}
          {...field("primaryFileId", (value) => labelOf(mainFiles, value))}
        />
      )}
      <ChoiceRow
        label="Status"
        choices={states}
        {...field("state", (value) => labelOf(states, value))}
      />
    </EditForm>
  );
}

function TagsRow({ edit }: { readonly edit: Edit<AssetForm> }) {
  const tags = edit.names("tags");
  const offers = useOffers("tag", tags.text);
  return (
    <ChipsRow label="Tags" addLabel="Add Tag" maxLength={MAX_LABEL} offers={offers} {...tags} />
  );
}

interface Choice {
  readonly value: string;
  readonly label: string;
}

const labelOf = (choices: readonly Choice[], value: string): string =>
  choices.find((choice) => choice.value === value)?.label ?? "";

/** The one that the asset has is there at once, before the others were read. */
function useLicenses({ license }: AssetDetailsView): readonly Choice[] {
  const catalog = useRead<Licenses>("/licenses", undefined, { isLive: true });
  const listed = catalog.data?.items ?? (license === null ? [] : [license]);
  return [
    { value: "", label: "Same as Pack" },
    ...listed.map(({ id, name }) => ({ value: id, label: name })),
  ];
}

export interface UnsavedProps {
  readonly onKeep: () => void;
  readonly onDiscard: () => void;
}

/** Asks before another asset takes the place of one in which something was typed. */
export function Unsaved({ onKeep, onDiscard }: UnsavedProps) {
  const keep = useRef<HTMLButtonElement>(null);
  useEffect(() => keep.current?.focus(), []);
  return (
    <section className="inset unsaved" aria-label="Changes Not Saved">
      <h2>Changes Not Saved</h2>
      <button type="button" className="plain" onClick={onDiscard}>
        Discard Changes
      </button>
      <button ref={keep} type="button" className="act" onClick={onKeep}>
        Keep Editing
      </button>
    </section>
  );
}
