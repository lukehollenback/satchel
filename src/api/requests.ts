import type { Context as RequestContext } from "hono";
import type { z } from "zod";

import { idSchema } from "./contract.ts";
import { RequestFailure } from "./failures.ts";
import { JSON_TYPE, mediaTypeOf } from "./guard.ts";

const MAX_PROBLEMS_SHOWN = 3;

/** The id in the address of a request. */
export function readId(c: RequestContext): string {
  return check(idSchema, c.req.param("id"), "id");
}

/** What comes after the `?` in the address. Each name has a list of values. */
export function readQuery<T extends z.ZodType>(c: RequestContext, schema: T): z.output<T> {
  return check(schema, c.req.queries());
}

export async function readBody<T extends z.ZodType>(
  c: RequestContext,
  schema: T,
): Promise<z.output<T>> {
  if (mediaTypeOf(c.req.header("content-type")) !== JSON_TYPE) {
    throw new RequestFailure(415, "unsupported_type", "The request needs a body of JSON.");
  }
  const text = await c.req.text();
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch (cause) {
    throw new RequestFailure(400, "bad_request", "The body is not valid JSON.", {}, { cause });
  }
  return check(schema, body);
}

/** Checks what came from outside. `name` says what it is when it has no fields of its own. */
export function check<T extends z.ZodType>(schema: T, value: unknown, name?: string): z.output<T> {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  const problems = result.error.issues
    .slice(0, MAX_PROBLEMS_SHOWN)
    .map(({ path, message }) => [path.join(".") || name, message].filter(Boolean).join(": "));
  throw new RequestFailure(
    400,
    "bad_request",
    `The request is not valid. ${problems.join(" ").replace(/([^.!?])$/, "$1.")}`,
  );
}
