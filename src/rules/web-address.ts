import { z } from "zod";

const MAX_LENGTH = 2048;
const INVALID = "Expected an http or https address.";

/** An address as a sidecar or a person may give it. Everything that stores one checks it here. */
export const webAddressSchema = z
  .string()
  .max(MAX_LENGTH)
  .regex(/^https?:\/\/[^\s\p{Cc}]+$/u, { error: INVALID, abort: true })
  .refine((value) => URL.canParse(value), INVALID);

export function isWebAddress(value: string): boolean {
  return webAddressSchema.safeParse(value).success;
}
