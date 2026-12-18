import type { UseQueryResult } from "@tanstack/react-query";
import { type ReactNode, useEffect } from "react";

import { ApiError } from "./api.ts";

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
  // Both are told for the whole page, and then it is read again by itself.
  const code = query.error instanceof ApiError ? query.error.code : null;
  if (code === "offline" || code === "login_required") return null;
  return (
    <div role="alert">
      <p>{query.error.message}</p>
      <button type="button" className="act" onClick={() => void query.refetch()}>
        Try Again
      </button>
    </div>
  );
}
