import { useLayoutEffect, useRef } from "react";

import type { NamedGroup, PackGroup } from "../../../src/api/contract.ts";
import { Failed, Loaded } from "../page.tsx";
import { type OpenPanel, SidePanel } from "../side-panel.tsx";
import { useEditState } from "../use-edit.ts";
import { formatCount, INFO_LABELS } from "../words.ts";
import { type Group, useGroup } from "./group.ts";
import { GroupEdit } from "./group-edit.tsx";
import { InfoTitle } from "./info-title.tsx";
import { NarrowTo } from "./narrow-to.tsx";

export interface GroupPanelProps extends OpenPanel {
  readonly group: Group;
}

/** What is known about a collection, a vendor or a tag, or its name as a field (AC-U191, AC-U231). */
export function GroupPanel({ group, ...open }: GroupPanelProps) {
  const query = useGroup<NamedGroup | PackGroup>(group);
  const { data } = query;
  const { isOpen: isEditing, open: startEditing } = useEditState(data?.id ?? "");
  const hadFocus = useRef(false);
  useLayoutEffect(() => {
    // No form took the place of the last one, so the next one is opened by a person.
    if (!isEditing) hadFocus.current = false;
  }, [isEditing]);
  const label = INFO_LABELS[group.kind];
  return (
    <SidePanel
      {...open}
      label={label}
      edits={data === undefined ? [] : [data.id]}
      title={
        data !== undefined && (
          <InfoTitle info={group} name={data.name} assets={data.assets} isEditing={isEditing}>
            {group.kind !== "tag" && <span>{formatCount(data.packs, "Pack")}</span>}
          </InfoTitle>
        )
      }
      isEditing={isEditing}
      onEdit={data === undefined ? null : startEditing}
    >
      {data !== undefined && <Failed query={query} />}
      <Loaded query={query}>
        {(saved) =>
          isEditing ? (
            <GroupEdit
              key={saved.id}
              group={group}
              saved={saved}
              label={`Edit ${label}`}
              hadFocus={hadFocus}
            />
          ) : (
            "firstPacks" in saved && <PacksOf group={group} saved={saved} />
          )
        }
      </Loaded>
    </SidePanel>
  );
}

interface PacksOfProps {
  readonly group: Group;
  readonly saved: PackGroup;
}

/** The first packs by name. All of them are in the library that is narrowed to the group. */
function PacksOf({ group, saved: { packs, firstPacks } }: PacksOfProps) {
  if (firstPacks.length === 0) return null;
  return (
    <section>
      <h2>Packs</h2>
      <ul className="file-list">
        {firstPacks.map(({ id, name, assets }) => (
          <li key={id}>
            <NarrowTo to={{ kind: "pack", value: id }} className="named-count">
              <bdi className="two-lines" title={name}>
                {name}
              </bdi>
              <span className="quiet">{formatCount(assets, "Asset")}</span>
            </NarrowTo>
          </li>
        ))}
      </ul>
      {packs > firstPacks.length && (
        <div className="panel-links">
          <NarrowTo to={group} className="plain">
            Show All
          </NarrowTo>
        </div>
      )}
    </section>
  );
}
