import { z } from "zod";

import { cleanText, isBlank } from "./plain-text.ts";

// What the values that describe a library may be, whether a sidecar or a person gives them (spec
// §3.1 and §6). The pages use it too, so nothing here may need Node.

export const MAX_LABEL = 300;
export const MAX_PROSE = 10_000;
export const MAX_TAGS = 100;

const BREAKS = /[\t\n\v\f\r\x85\u2028\u2029]+/g;
const CONTROLS = /\p{Cc}/gu;

const tooLong = (max: number): string =>
  `Can have at most ${max.toLocaleString("en-US")} characters.`;

/**
 * Text for people on one line, so breaks become spaces and other control characters go. Half of a
 * character pair, which JSON allows, would not survive storage.
 */
export const line = (max: number) =>
  z
    .string()
    .max(max, tooLong(max))
    .overwrite((value) => value.toWellFormed().replace(BREAKS, " ").replace(CONTROLS, "").trim());

/** Longer text, which keeps its line breaks and tabs. */
export const prose = z
  .string()
  .max(MAX_PROSE, tooLong(MAX_PROSE))
  .overwrite((value) => cleanText(value).trim());

/** A line that cannot be empty, or hold only what nobody can see. */
export const label = line(MAX_LABEL)
  .min(1, "Cannot be empty.")
  .refine((value) => !isBlank(value), "Cannot be empty.");

/** Whether a person would take a value for an empty one, although it is none. */
const looksEmpty = (value: string): boolean => value !== "" && isBlank(value);

/** A line that can be empty, as a person types it. */
export const optionalLine = line(MAX_LABEL).refine(
  (value) => !looksEmpty(value),
  "Has nothing that can be seen.",
);

/** A line that can be empty, as a sidecar gives it. What nobody can see is empty too. */
export const statedLine = line(MAX_LABEL).overwrite((value) => (looksEmpty(value) ? "" : value));

export const TOO_MANY_TAGS = `Can have at most ${MAX_TAGS} tags.`;
export const tagList = z.array(label).max(MAX_TAGS, TOO_MANY_TAGS);
