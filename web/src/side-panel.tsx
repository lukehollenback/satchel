import "./styles/side-panel.css";

import { type ReactNode, type RefObject, useEffect, useRef } from "react";

import { Glyph } from "./glyph.tsx";
import { Sheet } from "./sheet.tsx";
import { useEditFocus } from "./use-edit-focus.ts";

const PANEL = ".side-panel";

/** Whether something is filled in there, which would be lost from view with the panel (AC-U145). */
export const isPanelFilledIn = (): boolean => document.querySelector(`${PANEL} form`) !== null;

/** Gives the focus to the panel that something is in, or to its first field, and shows its beginning. */
export function focusPanel(inside: HTMLElement | null, wantsField = false): void {
  const panel = inside?.closest<HTMLElement>(PANEL);
  if (!panel) return;
  panel.scrollTop = 0;
  const field = wantsField ? panel.querySelector<HTMLElement>("form input") : null;
  (field ?? panel).focus();
}

/** Goes back to the form that is in the panel. */
export function focusPanelField(): void {
  document.querySelector<HTMLElement>(`${PANEL} form input`)?.focus();
}

/** Goes back to the question that waits for an answer in the panel. */
export function focusQuestion(): void {
  document.querySelector<HTMLElement>(`${PANEL} .unsaved > .act`)?.focus();
}

interface UnsavedProps {
  readonly onKeep: () => void;
  readonly onDiscard: () => void;
}

/** What each panel gets from what decides which one is there. */
export interface OpenPanel {
  /** Is in the panel, so that it can be found. */
  readonly top: RefObject<HTMLDivElement | null>;
  /** When something else waits for what becomes of the changes in this one. */
  readonly unsaved: UnsavedProps | null;
  readonly onClose: () => void;
}

export interface SidePanelProps extends OpenPanel {
  /** The name of it for a screen reader. */
  readonly label: string;
  /** Of what it shows. */
  readonly id: string;
  readonly title: ReactNode;
  readonly isEditing: boolean;
  /** Null while there is nothing to edit. */
  readonly onEdit: (() => void) | null;
  /** The selector of another "Edit", outside of the panel. */
  readonly editFrom?: string;
  /** What belongs to the title. */
  readonly lead?: ReactNode;
  readonly children: ReactNode;
}

/** What is open beside the library or a pack, or over it in a small window (spec §11). */
export function SidePanel(props: SidePanelProps) {
  const { label, id, top, title, isEditing, onEdit, editFrom, lead, unsaved, onClose } = props;
  useEditFocus(top, PANEL, id, isEditing, editFrom === undefined ? {} : { from: editFrom });
  useLastField(top, unsaved !== null);
  return (
    <Sheet
      label={label}
      className="side-panel"
      onClose={() => {
        if (!isPanelFilledIn()) onClose();
      }}
    >
      <div ref={top} className="side-top">
        <div className="side-title">{title}</div>
        {onEdit !== null && !isEditing && (
          <button
            type="button"
            className="round"
            data-edit
            aria-label="Edit"
            title="Edit"
            onClick={onEdit}
          >
            <Glyph name="edit" />
          </button>
        )}
        <button type="button" className="round" aria-label="Close" title="Close" onClick={onClose}>
          <Glyph name="close" />
        </button>
      </div>
      {lead}
      {unsaved !== null && <Unsaved {...unsaved} />}
      {props.children}
    </Sheet>
  );
}

/** Asks before something else takes the place of what was typed. */
function Unsaved({ onKeep, onDiscard }: UnsavedProps) {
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

/**
 * Once the question is gone and the form stays, the focus goes back to the field that had it last, or
 * else to the first. The question can also go away with a step back in the browser.
 */
function useLastField(top: RefObject<HTMLElement | null>, isAsked: boolean): void {
  const last = useRef<Element | null>(null);
  useEffect(() => {
    const panel = top.current?.closest<HTMLElement>(PANEL);
    const note = ({ target }: FocusEvent): void => {
      if (target instanceof Element && target.closest("form") !== null) last.current = target;
    };
    panel?.addEventListener("focusin", note);
    return () => panel?.removeEventListener("focusin", note);
  }, [top]);
  const wasAsked = useRef(isAsked);
  useEffect(() => {
    const isOver = wasAsked.current && !isAsked;
    wasAsked.current = isAsked;
    // Who went on with something else is not called back.
    if (!isOver || document.activeElement !== document.body) return;
    const panel = top.current?.closest(PANEL);
    const isThere = panel?.contains(last.current) === true;
    const field = isThere ? last.current : panel?.querySelector("form input");
    if (field instanceof HTMLElement) field.focus();
  }, [top, isAsked]);
}
