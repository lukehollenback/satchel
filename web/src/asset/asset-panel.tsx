import "../styles/asset.css";

import { useState } from "react";

import type { AssetDetailsView } from "../../../src/api/contract.ts";
import { type Address, policyParams } from "../address.ts";
import { go, readCurrentAddress } from "../navigation.tsx";
import { Failed, Loaded } from "../page.tsx";
import { type Judged, judgedOf } from "../policies/policy-result.tsx";
import { useRead } from "../queries.ts";
import { focusPanel, type OpenPanel, SidePanel } from "../side-panel.tsx";
import { useEditState } from "../use-edit.ts";
import { LicenseCard } from "./applied-license.tsx";
import { AssetEdit } from "./asset-edit.tsx";
import { AssetFacts } from "./asset-facts.tsx";
import { AssetFiles } from "./asset-files.tsx";
import { AssetNotices } from "./asset-notices.tsx";
import { AssetPack, AssetTitle } from "./asset-title.tsx";
import { Regroup } from "./regroup.tsx";
import { type RegroupDraft, useRegroupDraft } from "./regroup-draft.ts";
import { type Regrouped, RegroupedNote } from "./regrouped.tsx";
import { Stage } from "./stage.tsx";
import { TagList } from "./tag-list.tsx";

export interface AssetPanelProps extends OpenPanel {
  /** The asset to show. Without one, there is no panel of an asset. */
  readonly id: string | undefined;
  /** The library or the pack that it is open in. */
  readonly address: Address;
}

/** What was done last, until another asset is opened. */
interface Note {
  readonly done: Regrouped;
  readonly isSeen: boolean;
}

/** The open asset (spec §11, AC-U91). */
export function AssetPanel({ id, address, ...panel }: AssetPanelProps) {
  const [note, setNote] = useState<Note | null>(null);
  const isHere = note !== null && note.done.asset.id === id;
  // It is told once. Who comes back to the asset later does not need it again (AC-U99).
  if (isHere && !note.isSeen) setNote({ ...note, isSeen: true });
  if (note?.isSeen && !isHere) setNote(null);
  const tell = (done: Regrouped): void => {
    setNote({ done, isSeen: false });
    const current = readCurrentAddress();
    // It can be another one by now, or none.
    if (current.asset !== done.asset.id && !done.goneIds.includes(current.asset ?? "")) return;
    go({ ...current, asset: done.asset.id }, { isReplacing: true });
    focusPanel(panel.top.current);
  };
  if (id === undefined) return null;
  return (
    <OpenAsset
      {...panel}
      id={id}
      address={address}
      done={isHere ? note.done : null}
      onRegrouped={tell}
    />
  );
}

interface OpenAssetProps extends OpenPanel {
  readonly id: string;
  readonly address: Address;
  readonly done: Regrouped | null;
  readonly onRegrouped: (done: Regrouped) => void;
}

function OpenAsset({ id, address, done, onRegrouped, ...panel }: OpenAssetProps) {
  const asset = useRead<AssetDetailsView>(`/assets/${id}`, policyParams(address.filter), {
    keepsLast: true,
  });
  const form = useRegroupDraft(id);
  const { isOpen: isEditing, open: startEditing } = useEditState(id);
  const { data } = asset;
  return (
    <SidePanel
      {...panel}
      label="Asset"
      id={id}
      title={data !== undefined && <AssetTitle asset={data} isEditing={isEditing} />}
      isEditing={isEditing}
      onEdit={data !== undefined && form === undefined ? startEditing : null}
      lead={
        <>
          {data !== undefined && <AssetPack asset={data} address={address} />}
          {/* Always there, so that a screen reader says what comes into it. */}
          <div role="status">
            {done !== null && <RegroupedNote done={done} address={address} />}
          </div>
        </>
      }
    >
      {data !== undefined && <Failed query={asset} />}
      <Loaded query={asset}>
        {(details) =>
          isEditing ? (
            <AssetEdit key={id} asset={details} />
          ) : (
            <AssetDetails
              key={id}
              asset={details}
              policy={judgedOf(address.filter, asset)}
              form={form}
              onEdit={startEditing}
              onRegrouped={onRegrouped}
            />
          )
        }
      </Loaded>
    </SidePanel>
  );
}

interface AssetDetailsProps {
  readonly asset: AssetDetailsView;
  readonly policy: Judged;
  readonly form: RegroupDraft | undefined;
  readonly onEdit: () => void;
  readonly onRegrouped: (done: Regrouped) => void;
}

function AssetDetails({ asset, policy, form, onEdit, onRegrouped }: AssetDetailsProps) {
  const { description, tags, license, hasOwnLicense, notices } = asset;
  const isAskedForLicense = notices.some(({ type }) => type === "choose-license");
  return (
    <>
      {/* What is chosen in a form would be lost with it. */}
      <AssetNotices asset={asset} onRename={form === undefined ? onEdit : null} />
      <Stage asset={asset} />
      {description !== null && (
        <p className="prose" dir="auto">
          {description}
        </p>
      )}
      <TagList tags={tags} />
      <AssetFacts asset={asset} />
      {/* The notice says it already, and with what can be done about it. */}
      {(license !== null || policy !== null || !isAskedForLicense) && (
        <LicenseCard license={license} isOwn={hasOwnLicense} policy={policy} />
      )}
      <AssetFiles files={asset.files} />
      <Regroup asset={asset} draft={form} onDone={onRegrouped} />
    </>
  );
}
