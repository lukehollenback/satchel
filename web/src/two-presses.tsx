import { Glyph } from "./glyph.tsx";

/** Whether the person was asked about a removal. A refusal ends that. */
export type Question = "none" | "asked" | "refused";

const focusWhenLost = (button: HTMLElement | null): void => {
  if (document.activeElement === document.body) button?.focus();
};

export interface TwoPressesProps {
  /** What the first button says, such as "Remove Tag". */
  readonly ask: string;
  /** What the second one says, with what it reaches. */
  readonly confirm: string;
  readonly isBusy: boolean;
  readonly question: Question;
  readonly onAsk: () => void;
  readonly onConfirm: () => void;
  /** Why it was refused. */
  readonly problem: string | null;
}

/**
 * For what cannot be taken back. The first press only asks, and the second one does it. Whoever
 * keeps the `question` lets it begin again after a refusal (AC-D22).
 */
export function TwoPresses(props: TwoPressesProps) {
  const { ask, confirm, isBusy, question, onAsk, onConfirm, problem } = props;
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: It only leaves out what a held key repeats.
    <div
      className="more-acts"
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
            if (!isBusy) onConfirm();
          }}
        >
          <Glyph name="close" />
          {confirm}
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
          {ask}
        </button>
      )}
      <p className="no" role="alert">
        {problem}
      </p>
    </div>
  );
}
