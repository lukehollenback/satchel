import { useRef, useState } from "react";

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

export function CopyPath({ path }: { readonly path: string }) {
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
      <button type="button" className="plain" onClick={copy}>
        {outcome === "copied" ? "Copied Path" : "Copy Path"}
      </button>
      <p role="status">
        {outcome === "refused" &&
          "The browser did not let Satchel copy it. The path is selected, so copy it with the keyboard."}
      </p>
    </div>
  );
}
