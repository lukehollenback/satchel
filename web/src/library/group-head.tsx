import { useQueryClient } from "@tanstack/react-query";
import { type RefObject, useEffect, useLayoutEffect, useRef, useState } from "react";

import type { Created, NamedGroup, RenameRequest } from "../../../src/api/contract.ts";
import { MAX_LABEL } from "../../../src/rules/value-fields.ts";
import { type LibraryFilter, withTags } from "../address.ts";
import { sendJson } from "../api.ts";
import { EditButton } from "../edit-button.tsx";
import { EditForm, TextRow } from "../edit-form.tsx";
import { Glyph } from "../glyph.tsx";
import { useFocusHandedOn } from "../hand-on-focus.ts";
import { type Change, useChange } from "../licenses/use-change.ts";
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
  const { collectionId, tag = [] } = shown.filter;
  const goTo = (filter: LibraryFilter): void => go({ ...shown, filter }, { isReplacing: true });
  if (group.kind === "collection") {
    if (collectionId === group.id && left !== null)
      goTo({ ...shown.filter, collectionId: left.id });
    return;
  }
  if (!tag.includes(group.name)) return;
  const names = tag.flatMap((name) => (name !== group.name ? [name] : left ? [left.name] : []));
  goTo(withTags(shown.filter, [...new Set(names)]));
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

/** Reads the group, and puts the present name of a tag into an address with a former one (§3.1). */
function useGroup(group: Group): NamedGroup | undefined {
  const { data } = useRead<NamedGroup>(...readingOf(group));
  const goOn = useFollow(group);
  useEffect(() => {
    if (group.kind === "tag" && data !== undefined && data.name !== group.name) goOn(data);
  });
  return data;
}

function FollowedTag({ name }: { readonly name: string }) {
  useGroup({ kind: "tag", name });
  return null;
}

/** For a page that is filtered by tags and has no heading for them. */
export function FollowedTags({ filter: { tag = [] } }: GroupHeadsProps) {
  return tag.map((name) => <FollowedTag key={name} name={name} />);
}

function GroupHead({ group }: { readonly group: Group }) {
  const data = useGroup(group);
  const place = useRef<HTMLElement>(null);
  const hadFocus = useRef(false);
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
            <GroupEdit key={data.id} group={group} saved={data} hadFocus={hadFocus} />
          ) : (
            <EditButton onClick={open} />
          )}
        </>
      )}
    </section>
  );
}

type Taken = NonNullable<ReturnType<typeof useEdit>["taken"]>;

interface GroupEditProps {
  readonly group: Group;
  readonly saved: NamedGroup;
  /** Whether the last form had the focus. After a merge, the form of what is left takes its place. */
  readonly hadFocus: RefObject<boolean>;
}

/** The name of a collection or a tag, with a merge when something else has it (AC-D10). */
function GroupEdit({ group, saved, hadFocus }: GroupEditProps) {
  const card = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const { current } = card;
    if (hadFocus.current) current?.querySelector("input")?.focus({ preventScroll: true });
    hadFocus.current = false;
    return () => {
      hadFocus.current = current?.contains(document.activeElement) ?? false;
    };
  }, [hadFocus]);
  const goOn = useFollow(group);
  const { id, name, revision } = saved;
  const { kind } = group;
  /** What the person agreed to merge it with, under the name that was typed. */
  const merge = useRef<{ readonly typed: string; readonly into: Taken } | null>(null);
  /** What became of it. The answer of the server has only the id. */
  const left = useRef(saved);
  const edit = useEdit<{ readonly name: string }>({
    id,
    saved: { name },
    revision,
    send: async ({ name: typed = name }, shown) => {
      const into = merge.current?.typed === typed ? merge.current.into : null;
      merge.current = null;
      // By its id, because somebody can have given that name to another one since (AC-D10).
      const body: RenameRequest =
        into === null
          ? { revision: shown, name: typed }
          : { revision: shown, name: into.name, mergeInto: into.id };
      const path = kind === "tag" ? "/tags" : "/collections";
      const result = await sendJson<Created>("PATCH", `${path}/${id}`, body);
      left.current = { ...saved, id: result.id, name: into?.name ?? typed.trim() };
      return result;
    },
    onSent: () => goOn(left.current),
  });
  const [question, setQuestion] = useState<Question>("none");
  const removal = useChange<void, void>({
    send: () => {
      const shown = new URLSearchParams({ revision, count: String(saved.assets) });
      return sendJson("DELETE", `/tags/${id}?${shown}`, {});
    },
    onSent: () => {
      edit.cancel();
      follow(group, null);
    },
    // Another number is another question, also for who pressed twice.
    onFailed: () => setQuestion("refused"),
  });
  const field = edit.field("name");
  const { taken } = edit;
  // Each of them makes another tag of it, so one waits for the other.
  const isBusy = edit.isSaving || removal.isPending;
  return (
    <div ref={card} className="glass card edit-card">
      <EditForm
        label={kind === "tag" ? "Edit Tag" : "Edit Collection"}
        problem={edit.problem}
        isSaving={isBusy}
        onSave={edit.save}
        onCancel={edit.cancel}
      >
        <TextRow label="Name" maxLength={MAX_LABEL} isRequired {...field} />
        {taken !== null && (
          <div className="group-acts">
            <button
              type="button"
              className="plain"
              aria-disabled={isBusy}
              onClick={({ currentTarget }) => {
                if (isBusy) return;
                // The button goes away, so the keyboard goes on in the name.
                currentTarget.form?.querySelector("input")?.focus();
                merge.current = { typed: field.value, into: taken };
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
          <RemoveTag
            assets={saved.assets}
            isBusy={isBusy}
            question={question}
            onAsk={() => setQuestion("asked")}
            removal={removal}
          />
        )}
      </EditForm>
    </div>
  );
}

/** Whether the person was asked about a removal. A refusal ends that. */
type Question = "none" | "asked" | "refused";

const focusWhenLost = (button: HTMLElement | null): void => {
  if (document.activeElement === document.body) button?.focus();
};

interface RemoveTagProps {
  /** How many lose the tag. */
  readonly assets: number;
  readonly isBusy: boolean;
  readonly question: Question;
  readonly onAsk: () => void;
  readonly removal: Change<void>;
}

/**
 * The first press only asks, with the number of assets. When that is another one by now, nothing is
 * removed, and it begins again (AC-D22).
 */
function RemoveTag(props: RemoveTagProps) {
  const { assets, isBusy, question, onAsk, removal } = props;
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: It only leaves out what a held key repeats.
    <div
      className="group-acts"
      onKeyDown={(event) => {
        if (event.repeat && event.key === "Enter") event.preventDefault();
      }}
    >
      {question === "asked" ? (
        <button
          key="sure"
          // It takes the place of the one that had the focus.
          ref={(button) => button?.focus()}
          type="button"
          className="plain"
          aria-disabled={isBusy}
          onClick={() => {
            if (!isBusy) removal.make();
          }}
        >
          <Glyph name="close" />
          Remove From {formatCount(assets, "Asset")}
        </button>
      ) : (
        <button
          key="ask"
          // After a refusal it takes the place of the other one.
          ref={question === "refused" ? focusWhenLost : undefined}
          type="button"
          className="plain"
          aria-disabled={isBusy}
          onClick={() => {
            if (!isBusy) onAsk();
          }}
        >
          <Glyph name="close" />
          Remove Tag
        </button>
      )}
      <p className="no" role="alert">
        {removal.error?.message}
      </p>
    </div>
  );
}
