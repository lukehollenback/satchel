import { type ReactNode, useRef, useState } from "react";

/**
 * Copies what is selected. A browser keeps its newer way for pages with `https`, and most people
 * open Satchel by an address at home, where it has none (AC-U94).
 */
function copySelected(element: HTMLElement, text: string): boolean {
  getSelection()?.selectAllChildren(element);
  const write = (event: ClipboardEvent): void => {
    event.clipboardData?.setData("text/plain", text);
    event.preventDefault();
  };
  document.addEventListener("copy", write, { once: true });
  try {
    return document.execCommand("copy");
  } finally {
    document.removeEventListener("copy", write);
  }
}

type Outcome = "none" | "copied" | "refused";

export interface CopyPathProps {
  readonly path: string;
  /** Other buttons in the same line. */
  readonly children: ReactNode;
}

export function CopyPath({ path, children }: CopyPathProps) {
  const text = useRef<HTMLElement>(null);
  const [outcome, setOutcome] = useState<Outcome>("none");
  const copy = (): void => {
    if (text.current === null) return;
    setOutcome(copySelected(text.current, path) ? "copied" : "refused");
  };
  return (
    <div className="copy-path">
      <p className="quiet">
        <bdi ref={text}>{path}</bdi>
      </p>
      <div className="asset-acts">
        <button type="button" className="act" onClick={copy}>
          {outcome === "copied" ? "Copied Path" : "Copy Path"}
        </button>
        {children}
      </div>
      <p role="status">{outcome === "refused" && "Copy the selected path with the keyboard."}</p>
    </div>
  );
}
