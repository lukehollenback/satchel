import {
  type FocusEvent,
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
} from "react";

import { firstAbove, isSeen, mainOf, observePage, placeInPage, scrolledInto } from "./view.ts";

// How a list that is longer than the view keeps its place, whatever changes in it (AC-U26, AC-U95).

/** What a person can scroll with. */
const SCROLLING_INPUTS = ["wheel", "touchmove", "keydown", "pointerdown"] as const;

/** What is above a list and can be edited there. */
const EDITED = ":is(.pack-head, .group-head)";

/** What stays where it is when something above it opens or closes. */
interface Held {
  readonly thing: Element;
  readonly place: number;
  readonly scrollTop: number;
  /** How many forms were open above the list. */
  readonly forms: number;
}

const formsAbove = (main: HTMLElement): NodeListOf<Element> =>
  main.querySelectorAll(`${EDITED} form`);

/**
 * What a person looks at: the first thing in view that is above the list, or else the list. It is the
 * list too when they went on from an open form, because other things change with the form when it
 * closes. Nothing at the very top, where what is new is to be seen.
 */
function heldNow(list: HTMLElement): Held | null {
  const main = mainOf(list);
  const { scrollTop } = main;
  if (scrollTop <= 0) return null;
  const forms = formsAbove(main);
  const hasLeftForm = forms.length > 0 && ![...forms].some(isSeen);
  const thing = hasLeftForm ? list : (firstAbove(list) ?? list);
  return { thing, place: placeInPage(thing), scrollTop, forms: forms.length };
}

/** Whether a person has just opened a form above the list, and so looks at that and not at the list. */
function hasOpenedForm(held: Held): boolean {
  const forms = formsAbove(mainOf(held.thing));
  if (forms.length <= held.forms) return false;
  return [...forms].some((form) => form.contains(document.activeElement));
}

/** Whether the page was scrolled so that what is held stays in its place. */
function keepHeld(held: Held | null): boolean {
  if (held === null || !held.thing.isConnected || hasOpenedForm(held)) return false;
  const moved = placeInPage(held.thing) - held.place;
  if (Math.abs(moved) < 1) return false;
  const main = mainOf(held.thing);
  // At the end of a page that got shorter, the browser has scrolled already.
  const isAtEnd = main.scrollTop >= main.scrollHeight - main.clientHeight - 1;
  main.scrollTop = (isAtEnd ? held.scrollTop : main.scrollTop) + moved;
  return true;
}

/** Where everything in a list is. `A` names a place that stays the same when the list changes. */
export interface Placing<A> {
  /** What is to stay when the view begins there. Null at the very top, which shows what is new. */
  readonly anchorAt: (top: number) => A | null;
  /** Where the view has to begin for that, or null when it is not in the list. */
  readonly topOf: (anchor: A) => number | null;
  /** Where the next one is that followed the lost one, or else the end. */
  readonly topAfter: (anchor: A) => number;
  /** Whether the list had more when the anchor was set, so that it may come with the next part. */
  readonly hadMore: (anchor: A) => boolean;
}

export interface KeptPlaceOptions<A> {
  readonly list: RefObject<HTMLElement | null>;
  /** A new one whenever something in the list has another place. */
  readonly placing: Placing<A>;
  /** Of the list. 0 until it is known. */
  readonly width: number;
  readonly look: () => void;
  /** Where the view begins, or null for the top. Only its first value counts. */
  readonly start: A | null;
  /** Told after each scroll, for who wants to come back. */
  readonly onMove: (anchor: A | null) => void;
  readonly hasMore: boolean;
  /** Null while no more can be asked for. */
  readonly readMore: (() => void) | null;
  /** Whether the end of what was read is near. */
  readonly isNearEnd: boolean;
  /** Another value means that something else is to stay from now on. */
  readonly preferred?: string;
}

/**
 * Keeps what a person looks at where it is, and reads more near the end. When what they looked at is
 * gone, the next one takes its place (AC-U102).
 *
 * Gives what notes the place at once, for after a scroll by a script. The browser tells that one only
 * with the next frame, and a list that changes before would put the last place back. Also gives
 * whether the place of the beginning is still to be reached.
 */
export function useKeptPlace<A>(
  options: KeptPlaceOptions<A>,
): readonly [note: () => void, isSeeking: RefObject<boolean>] {
  const { list, placing, width, look, start, onMove, hasMore, readMore, isNearEnd } = options;
  const { preferred = "" } = options;
  const anchor = useRef(start);
  /** Whether a person came back and the list is not read as far as it was then. */
  const isSeeking = useRef(start !== null);
  /** Where the view was put. Until a person moves it, small shifts must not add up. */
  const putAt = useRef<number | null>(null);
  const note = useRef<() => void>(() => undefined);
  const held = useRef<Held | null>(null);

  useLayoutEffect(() => {
    const element = list.current;
    if (element === null || width === 0) return;
    const { current } = anchor;
    if (current === null) return;
    const found = placing.topOf(current);
    isSeeking.current &&= found === null && hasMore && placing.hadMore(current);
    if (isSeeking.current) return;
    const top = found ?? placing.topAfter(current);
    if (found === null) anchor.current = placing.anchorAt(top);
    const move = top - scrolledInto(element);
    if (Math.abs(move) >= 1) {
      mainOf(element).scrollTop += move;
      look();
    }
    putAt.current = scrolledInto(element);
    held.current = heldNow(element);
  }, [list, placing, width, hasMore, look]);

  useLayoutEffect(() => {
    const element = list.current;
    if (element === null) return;
    const main = mainOf(element);
    const listening = new AbortController();
    const { signal } = listening;
    let hasActed = false;
    const act = (): void => {
      hasActed = true;
    };
    for (const type of SCROLLING_INPUTS)
      main.addEventListener(type, act, { passive: true, signal });
    const follow = (): void => {
      // The browser itself moves when a shorter list takes the place of the last one.
      if (isSeeking.current && !hasActed) return;
      // A scroll is told before another size is, so what is above the list can have changed already.
      if (keepHeld(held.current)) look();
      held.current = heldNow(element);
      const top = scrolledInto(element);
      // It rounds where it was told to go, also some time later.
      if (putAt.current !== null && Math.abs(top - putAt.current) < 1) return;
      putAt.current = null;
      anchor.current = placing.anchorAt(top);
      isSeeking.current = false;
      onMove(anchor.current);
    };
    note.current = follow;
    onMove(anchor.current);
    main.addEventListener("scroll", follow, { passive: true, signal });
    // What is above the list can open and close, also by itself when an answer comes.
    const sizes = new ResizeObserver(follow);
    observePage(element, sizes);
    signal.addEventListener("abort", () => sizes.disconnect());
    return () => listening.abort();
  }, [list, placing, onMove, look]);

  const lastPreferred = useRef(preferred);
  useLayoutEffect(() => {
    if (lastPreferred.current === preferred) return;
    lastPreferred.current = preferred;
    if (list.current === null || isSeeking.current) return;
    putAt.current = null;
    anchor.current = placing.anchorAt(scrolledInto(list.current));
  }, [list, placing, preferred]);

  // A part can arrive before the page was drawn while it was read. Then only `placing` is new, also
  // when the end is still near (AC-U131).
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new placing has to ask again.
  useEffect(() => {
    if (readMore === null || width === 0) return;
    if (isNearEnd || isSeeking.current) readMore();
  }, [readMore, isNearEnd, width, placing]);

  return [useCallback(() => note.current(), []), isSeeking];
}

/** Whether the focus goes to something outside of where this is listened to. */
export function isLeft({ target, currentTarget, relatedTarget }: FocusEvent<HTMLElement>): boolean {
  // Another window in front does not take the focus from what has it on this page.
  return document.activeElement !== target && !currentTarget.contains(relatedTarget);
}
