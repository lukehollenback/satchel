import type { UseQueryResult } from "@tanstack/react-query";
import { type ReactNode, useEffect, useRef } from "react";

import { ApiError } from "./api.ts";
import { useFocusHandedOn } from "./hand-on-focus.ts";

export interface PageProps {
  /** What the tab of the browser says. */
  readonly title: string;
  /** Without it, the page is one column of text. */
  readonly className?: string;
  readonly children: ReactNode;
}

/** The part below the header. Every page has one, and gets the focus there when it is opened. */
export function Page({ title, className = "page", children }: PageProps) {
  useEffect(() => {
    document.title = `${title} – Satchel`;
  }, [title]);
  return (
    <main className={className} tabIndex={-1}>
      {children}
    </main>
  );
}

export interface LoadedProps<T> {
  readonly query: UseQueryResult<T>;
  readonly children: (data: T) => ReactNode;
}

/** Shows what was read, also when reading it again failed. */
export function Loaded<T>({ query, children }: LoadedProps<T>) {
  if (query.data !== undefined) return children(query.data);
  if (query.error === null) return <p className="quiet loading">Loading…</p>;
  return <Failed query={query} />;
}

/** Whether the whole page says it already. Then it is also read again by itself. */
export function isToldAbove(error: unknown): boolean {
  const code = error instanceof ApiError ? error.code : null;
  return code === "offline" || code === "login_required";
}

/** Says why something could not be read, with a button to try again. */
export function Failed({ query }: { readonly query: Pick<UseQueryResult, "error" | "refetch"> }) {
  if (query.error === null || isToldAbove(query.error)) return null;
  return <Problem message={query.error.message} onRetry={() => void query.refetch()} />;
}

interface ProblemProps {
  readonly message: string;
  readonly onRetry: () => void;
}

/** It is gone as soon as the button is used. */
function Problem({ message, onRetry }: ProblemProps) {
  const problem = useRef<HTMLDivElement>(null);
  useFocusHandedOn(problem);
  return (
    <div ref={problem} role="alert">
      <p>{message}</p>
      <button type="button" className="act" onClick={onRetry}>
        Try Again
      </button>
    </div>
  );
}
