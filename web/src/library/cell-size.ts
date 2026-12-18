import { useState } from "react";

import { DEFAULT_SIZE, MAX_SIZE, MIN_SIZE } from "./shelf-places.ts";

const KEY = "satchel.cell-size";

function readSize(): number {
  const size = Number(localStorage.getItem(KEY) ?? DEFAULT_SIZE);
  return size >= MIN_SIZE && size <= MAX_SIZE ? size : DEFAULT_SIZE;
}

/** The size of a cell in pixels, which this browser remembers. */
export function useCellSize(): readonly [number, (size: number) => void] {
  const [size, setSize] = useState(readSize);
  const choose = (chosen: number): void => {
    localStorage.setItem(KEY, String(chosen));
    setSize(chosen);
  };
  return [size, choose];
}
