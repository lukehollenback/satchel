import type { Context as RequestContext } from "hono";
import type { z } from "zod";

import { FieldsRefusedError } from "../query/errors.ts";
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
  return check(schema, await readJson(c));
}

/** The body of an edit. What is wrong with its fields is told for each of them (AC-D17). */
export async function readEdit<T extends z.ZodType>(
  c: RequestContext,
  schema: T,
): Promise<z.output<T>> {
  const body = await readJson(c);
  const result = schema.safeParse(body);
  const problems = result.success ? null : findFieldProblems(result.error.issues);
  if (problems) throw new FieldsRefusedError(problems);
  return check(schema, body);
}

/** The parts of an edit that have fields. A collection and a tag only have a name. */
const FORM_PARTS: ReadonlySet<unknown> = new Set(["fields", "details", "terms"]);

/** The first problem of each field, or null when something else is wrong, such as an unknown one. */
function findFieldProblems(
  issues: readonly z.core.$ZodIssue[],
): Readonly<Record<string, string>> | null {
  const problems: Record<string, string> = {};
  for (const { path, message } of issues) {
    const field = FORM_PARTS.has(path[0]) ? path[1] : path[0];
    if (typeof field !== "string" || (path.length === 1 && field !== "name")) return null;
    problems[field] ??= message;
  }
  return problems;
}

async function readJson(c: RequestContext): Promise<unknown> {
  if (mediaTypeOf(c.req.header("content-type")) !== JSON_TYPE) {
    throw new RequestFailure(415, "unsupported_type", "The request needs a body of JSON.");
  }
  const text = await c.req.text();
  try {
    return JSON.parse(text);
  } catch (cause) {
    throw new RequestFailure(400, "bad_request", "The body is not valid JSON.", {}, { cause });
  }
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
