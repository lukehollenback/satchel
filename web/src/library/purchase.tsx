import { useRef, useState } from "react";

import type { PackDetailsView, SaveEntitlementRequest } from "../../../src/api/contract.ts";
import { MAX_LABEL, MAX_PROSE } from "../../../src/rules/value-fields.ts";
import { sendJson } from "../api.ts";
import { EditButton } from "../edit-button.tsx";
import { ChoiceRow, EditForm, TextRow } from "../edit-form.tsx";
import { useChange } from "../licenses/use-change.ts";
import { Link } from "../navigation.tsx";
import { type Question, TwoPresses } from "../two-presses.tsx";
import { dropEdit, useEdit, useEditState } from "../use-edit.ts";
import { useEditFocus } from "../use-edit-focus.ts";

type Entitlement = NonNullable<PackDetailsView["entitlement"]>;
type License = NonNullable<PackDetailsView["license"]>;
type PurchaseField = Exclude<keyof Entitlement, "revision" | "licenseId" | "licenseName">;

const MAX_RECEIPT = 2048;

const LABELS: Readonly<Record<PurchaseField, string>> = {
  store: "Seller",
  account: "Account",
  orderRef: "Order",
  purchasedAt: "Bought",
  seats: "Seats",
  receipt: "Receipt",
  notes: "Notes",
};
const FIELDS = Object.keys(LABELS) as readonly PurchaseField[];

/** As the form has it, with an empty text for none. */
type PurchaseForm = Readonly<Record<PurchaseField | "licenseId", string>>;

/** What is typed about a purchase is kept under this, beside what is typed about the pack. */
export const purchaseIdOf = (packId: string): string => `purchase ${packId}`;

export interface PurchaseProps {
  readonly pack: PackDetailsView;
  /** Of the pack. Without one, nothing can be said about a purchase (spec §7). */
  readonly license: License;
}

/** What was bought, as far as a person wrote it down, or its fields (AC-U182). */
export function Purchase({ pack, license }: PurchaseProps) {
  const { entitlement } = pack;
  const id = purchaseIdOf(pack.id);
  const place = useRef<HTMLElement>(null);
  const { isOpen, open } = useEditState(id);
  useEditFocus(place, ".purchase-part", id, isOpen);
  return (
    <section ref={place} className="purchase-part">
      <div className="purchase-head">
        <h2>Purchase</h2>
        {!isOpen && <EditButton add={entitlement === null && "Add Purchase"} onClick={open} />}
      </div>
      {isOpen && <PurchaseEdit pack={pack} license={license} />}
      {!isOpen && entitlement !== null && (
        <PurchaseView entitlement={entitlement} license={license} />
      )}
    </section>
  );
}

interface PurchaseViewProps {
  readonly entitlement: Entitlement;
  readonly license: License;
}

function PurchaseView({ entitlement, license }: PurchaseViewProps) {
  const { licenseId, licenseName } = entitlement;
  return (
    <dl className="purchase">
      {licenseId !== license.id && (
        <div>
          <dt>License</dt>
          <dd>
            <Link to={{ page: "license", id: licenseId, filter: {} }}>
              <bdi>{licenseName}</bdi>
            </Link>
          </dd>
        </div>
      )}
      {FIELDS.filter((field) => entitlement[field] !== null).map((field) => (
        <div key={field}>
          <dt>{LABELS[field]}</dt>
          <dd dir="auto">{entitlement[field]}</dd>
        </div>
      ))}
    </dl>
  );
}

function formOf(entitlement: Entitlement | null, license: License): PurchaseForm {
  const texts = FIELDS.map((field) => [field, String(entitlement?.[field] ?? "")]);
  return {
    ...(Object.fromEntries(texts) as Record<PurchaseField, string>),
    licenseId: entitlement?.licenseId ?? license.id,
  };
}

function PurchaseEdit({ pack, license }: PurchaseProps) {
  const { entitlement } = pack;
  const id = purchaseIdOf(pack.id);
  const saved = formOf(entitlement, license);
  const save = (body: SaveEntitlementRequest) =>
    sendJson("PUT", `/packs/${pack.id}/entitlement`, body);
  const licenses = [
    ...(entitlement ? [{ value: entitlement.licenseId, label: entitlement.licenseName }] : []),
    { value: license.id, label: license.name },
  ];
  const edit = useEdit<PurchaseForm>({
    id,
    saved,
    revision: entitlement?.revision ?? "",
    send: async (changed, revision) => {
      const { seats, licenseId: _, ...texts } = { ...saved, ...changed };
      const { licenseId } = changed;
      await save({
        revision: revision || null,
        entitlement: {
          ...texts,
          seats: seats === "" ? null : Number(seats),
          // The purchase moves only when the person says so (AC-L37).
          ...(licenseId === undefined ? {} : { licenseId }),
        },
      });
      return { id };
    },
    // The pack has another license by now.
    goneFrom: ({ licenseId }) =>
      licenseId === undefined || licenses.some(({ value }) => value === licenseId)
        ? []
        : ["licenseId"],
  });
  const [question, setQuestion] = useState<Question>("none");
  const removal = useChange<void, void>({
    send: () => save({ revision: entitlement?.revision ?? null, entitlement: null }),
    onRead: () => dropEdit(id),
    onFailed: () => setQuestion("refused"),
  });
  const isBusy = edit.isSaving || removal.isPending;
  const { field } = edit;
  const nameOf = (licenseId: string): string =>
    licenses.find(({ value }) => value === licenseId)?.label ?? "";
  return (
    <EditForm
      label="Purchase"
      problem={edit.problem}
      isSaving={isBusy}
      onSave={edit.save}
      onCancel={edit.cancel}
    >
      <TextRow label={LABELS.store} maxLength={MAX_LABEL} {...field("store")} />
      <TextRow label={LABELS.account} maxLength={MAX_LABEL} {...field("account")} />
      <TextRow label={LABELS.orderRef} maxLength={MAX_LABEL} {...field("orderRef")} />
      <TextRow label={LABELS.purchasedAt} maxLength={MAX_LABEL} {...field("purchasedAt")} />
      <TextRow label={LABELS.seats} type="number" {...field("seats")} />
      <TextRow label={LABELS.receipt} maxLength={MAX_RECEIPT} {...field("receipt")} />
      <TextRow label={LABELS.notes} maxLength={MAX_PROSE} isLong {...field("notes")} />
      {entitlement !== null && entitlement.licenseId !== license.id && (
        <ChoiceRow label="License" choices={licenses} {...field("licenseId", nameOf)} />
      )}
      {entitlement !== null && (
        <TwoPresses
          ask="Remove Purchase"
          confirm={`Remove Purchase of ${pack.name}`}
          isBusy={isBusy}
          question={question}
          onAsk={() => setQuestion("asked")}
          onConfirm={() => removal.make()}
          problem={removal.error?.message ?? null}
        />
      )}
    </EditForm>
  );
}
