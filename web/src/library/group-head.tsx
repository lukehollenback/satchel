import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";

import type { Created, NamedGroup } from "../../../src/api/contract.ts";
import { MAX_LABEL } from "../../../src/rules/value-fields.ts";
import type { LibraryFilter } from "../address.ts";
import { sendJson } from "../api.ts";
import { EditButton } from "../edit-button.tsx";
import { EditForm, TextRow } from "../edit-form.tsx";
import { Glyph } from "../glyph.tsx";
import { useFocusHandedOn } from "../hand-on-focus.ts";
import { useChange } from "../licenses/use-change.ts";
import { go, readCurrentAddress } from "../navigation.tsx";
import { keyOfRead, useRead } from "../queries.ts";
import { useEdit, useEditState } from "../use-edit.ts";
import { useEditFocus } from "../use-edit-focus.ts";
import { formatCount } from "../words.ts";

/** What the library is filtered by. An address has a collection by its id, and a tag by its name. */
type Group =
  | { readonly kind: "collection"; readonly id: string }
  | { readonly kind: "tag"; readonly name: string };

const readingOf = (group: Group): readonly [path: string, params: URLSearchParams | undefined] =>
  group.kind === "collection"
    ? [`/collections/${group.id}`, undefined]
    : ["/tags/named", new URLSearchParams({ name: group.name })];

/**
 * Filters by what became of the group, or no longer by it when that is nothing. Who filters by
 * something else by now stays there.
 */
function follow(group: Group, left: NamedGroup | null): void {
  const shown = readCurrentAddress();
  const { collectionId, tag = [], ...others } = shown.filter;
  const goTo = (filter: LibraryFilter): void => go({ ...shown, filter }, { isReplacing: true });
  if (group.kind === "collection") {
    if (collectionId === group.id && left !== null)
      goTo({ ...shown.filter, collectionId: left.id });
    return;
  }
  if (!tag.includes(group.name)) return;
  const names = tag.flatMap((name) => (name !== group.name ? [name] : left ? [left.name] : []));
  const collection = collectionId === undefined ? {} : { collectionId };
  goTo({ ...others, ...collection, tag: [...new Set(names)] });
}

export interface GroupHeadsProps {
  readonly filter: LibraryFilter;
}

/** The collection and the tags that the library is filtered by, above the shelves (AC-U191). */
export function GroupHeads({ filter: { collectionId, tag = [] } }: GroupHeadsProps) {
  if (collectionId === undefined && tag.length === 0) return null;
  return (
    <div className="group-heads">
      {collectionId !== undefined && <GroupHead group={{ kind: "collection", id: collectionId }} />}
      {tag.map((name, index) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: A renamed tag keeps its place and its form.
        <GroupHead key={index} group={{ kind: "tag", name }} />
      ))}
    </div>
  );
}

/** Goes on with what became of the group, which is known at once, so its heading does not go away. */
function useFollow(group: Group): (left: NamedGroup) => void {
  const client = useQueryClient();
  return (left) => {
    const { id, name } = left;
    const next: Group = group.kind === "tag" ? { kind: "tag", name } : { kind: "collection", id };
    client.setQueryData(keyOfRead(...readingOf(next)), left);
    follow(group, left);
  };
}

function GroupHead({ group }: { readonly group: Group }) {
  const { data } = useRead<NamedGroup>(...readingOf(group));
  const goOn = useFollow(group);
  useEffect(() => {
    // The address has a former name of the tag (spec §3.1).
    if (group.kind === "tag" && data !== undefined && data.name !== group.name) goOn(data);
  });
  const place = useRef<HTMLElement>(null);
  const { isOpen, open } = useEditState(data?.id ?? "");
  useFocusHandedOn(place);
  useEditFocus(place, ".group-head", "", isOpen);
  return (
    <section ref={place} className="group-head" hidden={data === undefined}>
      {data !== undefined && (
        <>
          <h2>
            <Glyph name={group.kind} />
            <bdi className="cut" title={data.name}>
              {data.name}
            </bdi>
          </h2>
          {isOpen ? (
            <GroupEdit key={data.id} group={group} saved={data} />
          ) : (
            <EditButton onClick={open} />
          )}
        </>
      )}
    </section>
  );
}

interface GroupEditProps {
  readonly group: Group;
  readonly saved: NamedGroup;
}

/** The name of a collection or a tag, with a merge when something else has it (AC-D10). */
function GroupEdit({ group, saved }: GroupEditProps) {
  const goOn = useFollow(group);
  const { id, name, revision } = saved;
  const { kind } = group;
  /** What the person agreed to merge it with, under the name that was typed. */
  const merge = useRef<{ readonly typed: string; readonly into: string } | null>(null);
  /** What became of it. The answer of the server has only the id. */
  const left = useRef(saved);
  const edit = useEdit<{ readonly name: string }>({
    id,
    saved: { name },
    revision,
    send: async ({ name: typed = name }, shown) => {
      const into = merge.current?.typed === typed ? merge.current.into : null;
      merge.current = null;
      const body =
        into === null
          ? { revision: shown, name: typed }
          : { revision: shown, name: into, merge: true };
      const path = kind === "tag" ? "/tags" : "/collections";
      const result = await sendJson<Created>("PATCH", `${path}/${id}`, body);
      left.current = { ...saved, id: result.id, name: into ?? typed.trim() };
      return result;
    },
    onSent: () => goOn(left.current),
  });
  const field = edit.field("name");
  const { taken } = edit;
  return (
    <div className="glass card edit-card">
      <EditForm
        label={kind === "tag" ? "Edit Tag" : "Edit Collection"}
        problem={edit.problem}
        isSaving={edit.isSaving}
        onSave={edit.save}
        onCancel={edit.cancel}
      >
        <TextRow label="Name" maxLength={MAX_LABEL} isRequired {...field} />
        {taken !== null && (
          <div className="group-acts">
            <button
              type="button"
              className="plain"
              onClick={({ currentTarget }) => {
                // The button goes away, so the keyboard goes on in the name.
                currentTarget.form?.querySelector("input")?.focus();
                merge.current = { typed: field.value, into: taken.name };
                edit.save();
              }}
            >
              <Glyph name="merge" />
              <span className="cut">
                Merge With <bdi>{taken.name}</bdi>
              </span>
            </button>
          </div>
        )}
        {kind === "tag" && (
          <RemoveTag group={group} saved={saved} isSaving={edit.isSaving} onRemoved={edit.cancel} />
        )}
      </EditForm>
    </div>
  );
}

interface RemoveTagProps extends GroupEditProps {
  /** The tag is about to be another one, so its removal waits. */
  readonly isSaving: boolean;
  readonly onRemoved: () => void;
}

/** The first press only asks, with the number of assets that lose the tag. */
function RemoveTag({ group, saved, isSaving, onRemoved }: RemoveTagProps) {
  const { id, revision, assets } = saved;
  const [isAsking, setIsAsking] = useState(false);
  const { make, isPending, error } = useChange<void, void>({
    send: () => sendJson("DELETE", `/tags/${id}?${new URLSearchParams({ revision })}`, {}),
    onSent: () => {
      onRemoved();
      follow(group, null);
    },
  });
  return (
    <div className="group-acts">
      {isAsking ? (
        <button
          key="sure"
          // It takes the place of the one that had the focus.
          ref={(button) => button?.focus()}
          type="button"
          className="plain"
          aria-disabled={isPending || isSaving}
          onClick={() => {
            if (!isSaving) make();
          }}
        >
          <Glyph name="close" />
          Remove From {formatCount(assets, "Asset")}
        </button>
      ) : (
        <button key="ask" type="button" className="plain" onClick={() => setIsAsking(true)}>
          <Glyph name="close" />
          Remove Tag
        </button>
      )}
      <p className="no" role="alert">
        {error?.message}
      </p>
    </div>
  );
}
