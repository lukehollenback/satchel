import { type ReactNode, type SubmitEvent, useEffect, useId, useRef } from "react";

import type { AssetDetailsView } from "../../../src/api/contract.ts";
import { Glyph } from "../glyph.tsx";
import { keepEnterFromChoices } from "../keep-enter.ts";
import { Problem } from "../licenses/problem.tsx";
import { CopyPath } from "./copy-path.tsx";
import { MergeForm } from "./merge-form.tsx";
import {
  closeRegroup,
  type MergeDraft,
  openRegroup,
  type RegroupDraft,
  type RegroupForm,
  type SplitDraft,
} from "./regroup-draft.ts";
import type { Regrouped } from "./regrouped.tsx";
import { SplitForm } from "./split-form.tsx";

interface RegroupSteps {
  readonly asset: AssetDetailsView;
  readonly onDone: (done: Regrouped) => void;
}

export interface RegroupProps extends RegroupSteps {
  /** The form that is open, with what was chosen and typed in it. */
  readonly draft: RegroupDraft | undefined;
}

/** What is done with the files: copy their path, or correct which belong together (spec §5.4). */
export function Regroup({ asset, onDone, draft }: RegroupProps) {
  /** The form that was cancelled, whose button gets the focus back. */
  const cancelled = useRef<RegroupForm | null>(null);
  const split = useRef<HTMLButtonElement>(null);
  const merge = useRef<HTMLButtonElement>(null);
  const open = draft?.form ?? null;
  useEffect(() => {
    if (open !== null || cancelled.current === null) return;
    (cancelled.current === "split" ? split : merge).current?.focus();
    cancelled.current = null;
  }, [open]);

  const form = {
    asset,
    onCancel: () => {
      cancelled.current = open;
      closeRegroup(asset.id);
    },
    onDone: (done: Regrouped) => {
      closeRegroup(asset.id);
      onDone(done);
    },
  };
  if (draft?.form === "split") return <SplitForm {...form} draft={draft} />;
  if (draft?.form === "merge") return <MergeForm {...form} draft={draft} />;
  return (
    <CopyPath path={asset.path}>
      {asset.files.length > 1 && (
        <button
          ref={split}
          type="button"
          className="plain"
          onClick={() => openRegroup(asset.id, "split")}
        >
          <Glyph name="split" />
          Split Asset
        </button>
      )}
      <button
        ref={merge}
        type="button"
        className="plain"
        onClick={() => openRegroup(asset.id, "merge")}
      >
        <Glyph name="merge" />
        Merge
      </button>
    </CopyPath>
  );
}

export interface RegroupFormProps<T extends SplitDraft | MergeDraft> extends RegroupSteps {
  readonly draft: T;
  readonly onCancel: () => void;
}

export interface FormFrameProps {
  readonly title: string;
  /** What the button says that does it. */
  readonly action: string;
  /** Whether enough is chosen. */
  readonly canSend: boolean;
  /** Whether it was not said yet what it will do. It can be sent then, but not at this moment. */
  readonly isForetelling?: boolean;
  readonly isPending: boolean;
  readonly problem: string | null;
  readonly onSend: () => void;
  readonly onCancel: () => void;
  readonly children: ReactNode;
}

/** What both forms have in common. It gets the focus when it opens, because its button is gone. */
export function FormFrame({
  title,
  action,
  canSend,
  isForetelling = false,
  isPending,
  problem,
  onSend,
  onCancel,
  children,
}: FormFrameProps) {
  const id = useId();
  const form = useRef<HTMLFormElement>(null);
  useEffect(() => form.current?.focus(), []);
  const submit = (event: SubmitEvent): void => {
    event.preventDefault();
    if (canSend && !isForetelling && !isPending) onSend();
  };
  return (
    <form
      ref={form}
      className="regroup"
      aria-labelledby={id}
      tabIndex={-1}
      onKeyDown={keepEnterFromChoices}
      onSubmit={submit}
    >
      <h2 id={id}>{title}</h2>
      {children}
      <Problem text={problem} />
      <div className="asset-acts">
        <button
          type="submit"
          className="act"
          disabled={!canSend}
          aria-disabled={isPending || isForetelling}
        >
          {action}
        </button>
        {/* What was sent cannot be taken back. */}
        <button
          type="button"
          className="plain"
          aria-disabled={isPending}
          onClick={() => {
            if (!isPending) onCancel();
          }}
        >
          Cancel
        </button>
      </div>
    </form>
  );
}
