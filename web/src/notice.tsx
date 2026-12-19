import { Children, type ReactNode, type RefObject, useLayoutEffect, useRef } from "react";

import type { Address } from "./address.ts";
import { FileName } from "./file-name.tsx";
import { Glyph } from "./glyph.tsx";
import type { GlyphName } from "./glyphs.ts";
import { Link } from "./navigation.tsx";
import { NOTICES, type NoticeType } from "./notice-words.ts";

export interface NoticeListProps {
  /** What a screen reader says for the whole list. */
  readonly label: string;
  /** One `Notice` for each, in the order of the server. Without any there is no list. */
  readonly children: ReactNode;
}

/** All notices of a page, in one list (spec §11.1). Inside of a `.card` they have no ground of their own. */
export function NoticeList({ label, children }: NoticeListProps) {
  if (Children.toArray(children).length === 0) return null;
  return (
    <ul className="notice-list" aria-label={label}>
      {children}
    </ul>
  );
}

export interface NoticeSubject {
  /** `license`, `pack`, `vendor` or `archive`, and for an asset its kind. */
  readonly glyph: GlyphName;
  readonly name: string;
  /** An archive has no page. */
  readonly to?: Address;
}

export interface NoticeProps {
  readonly type: NoticeType;
  /** Left out on the page of the subject itself (AC-U161). */
  readonly subject?: NoticeSubject | undefined;
  /** A count, a short value or one sentence. */
  readonly fact?: ReactNode;
  /** Why the last action was refused. */
  readonly problem?: string | null;
  /** The main action (`.act`) and then at most one other (`.plain`). */
  readonly actions?: ReactNode;
  /** Opens below the notice. */
  readonly form?: ReactNode;
}

/** The one form that every notice has (spec §11.1, AC-U161). */
export function Notice({ type, subject, fact, problem, actions, form }: NoticeProps) {
  const notice = useRef<HTMLLIElement>(null);
  useFocusHandedOn(notice);
  const { title, glyph, tone } = NOTICES[type];
  return (
    <li ref={notice} className="notice" tabIndex={-1}>
      <span className={`tile ${tone}`}>
        <Glyph name={glyph} />
      </span>
      <div className="notice-text">
        <h2>{title}</h2>
        <div className="notice-facts">
          {subject !== undefined && <Subject {...subject} />}
          {fact !== undefined && fact !== null && <span className="fact">{fact}</span>}
        </div>
        {/* Always there, so that a screen reader says what appears in it. */}
        <p className="no" role="alert">
          {problem}
        </p>
      </div>
      {actions !== undefined && <div className="notice-acts">{actions}</div>}
      {form}
    </li>
  );
}

/** What something is about. A name comes from outside, so it cannot turn the words around it. */
export function Subject({ glyph, name, to }: NoticeSubject) {
  const content = (
    <>
      <Glyph name={glyph} />
      {glyph === "archive" ? <FileName>{name}</FileName> : <bdi className="cut">{name}</bdi>}
    </>
  );
  if (to === undefined) {
    return (
      <span className="chip" title={name}>
        {content}
      </span>
    );
  }
  return (
    <Link to={to} className="chip" title={name}>
      {content}
    </Link>
  );
}

/** A notice that leaves with the focus in it gives that to the next one on the page (AC-U41). */
function useFocusHandedOn(notice: RefObject<HTMLLIElement | null>): void {
  useLayoutEffect(() => {
    const leaving = notice.current;
    // Runs before the notice is taken out, so it still has its place and the focus.
    return () => {
      if (!leaving?.contains(document.activeElement)) return;
      const around = leaving.parentElement?.closest<HTMLElement>('[tabindex="-1"]');
      const main = document.querySelector("main");
      const notices = [...(around ?? main ?? document).querySelectorAll<HTMLElement>(".notice")];
      (notices[notices.indexOf(leaving) + 1] ?? around ?? main)?.focus();
    };
  }, [notice]);
}
