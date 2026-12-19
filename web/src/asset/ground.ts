import { useState } from "react";

import { withStorage } from "../storage.ts";

/** What lies below a picture. The words are on the buttons. */
export const GROUND_LABELS = {
  grey: "Grey",
  light: "Light",
  dark: "Dark",
  checks: "Checks",
} as const;

export type Ground = keyof typeof GROUND_LABELS;

const KEY = "satchel.ground";

function readGround(): Ground {
  const stored = withStorage((storage) => storage.getItem(KEY));
  return stored !== null && Object.hasOwn(GROUND_LABELS, stored) ? (stored as Ground) : "grey";
}

/** The ground that this browser remembers, so that the next asset has it too. */
export function useGround(): readonly [Ground, (ground: Ground) => void] {
  const [ground, setGround] = useState(readGround);
  const choose = (chosen: Ground): void => {
    withStorage((storage) => storage.setItem(KEY, chosen));
    setGround(chosen);
  };
  return [ground, choose];
}
