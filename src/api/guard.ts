import { isIP } from "node:net";

import type { MiddlewareHandler } from "hono";

import { RequestFailure } from "./failures.ts";

export const JSON_TYPE = "application/json";
export const PNG_TYPE = "image/png";
export const BYTES_TYPE = "application/octet-stream";
/** None of them can be sent by a form or a script of another site without asking first. */
const BODY_TYPES: ReadonlySet<string> = new Set([JSON_TYPE, PNG_TYPE, BYTES_TYPE]);

/**
 * Tells Satchel's own page from every other site that the same browser has open (spec §2.4). It
 * stands before everything else that the server answers. `api` is what the paths of the API start
 * with.
 */
export function createGuard(publicBaseUrl: string, api: string): MiddlewareHandler {
  const publicUrl = new URL(publicBaseUrl);
  return async (c, next) => {
    const host = c.req.header("host")?.toLowerCase() ?? "";
    if (!isKnownHost(host, publicUrl.hostname)) {
      throw new RequestFailure(
        421,
        "wrong_host",
        "Satchel does not know the name that it was reached by. Use its IP address, or set PUBLIC_BASE_URL to the address that you use.",
      );
    }
    const site = c.req.header("sec-fetch-site");
    if (c.req.method === "GET" || c.req.method === "HEAD") {
      // It could not read the answer, but Satchel would work for it. A page can be linked to.
      if (site === "cross-site" && c.req.path.startsWith(`${api}/`)) {
        throw new RequestFailure(
          403,
          "wrong_origin",
          "Satchel answers no request of another site.",
        );
      }
    } else {
      // Another program on this computer can have the same name at another port or without
      // encryption, so the address has to be the same as a whole.
      const ownOrigin = host === publicUrl.host ? publicUrl.origin : `http://${host}`;
      if (!isFromOwnPage(site, c.req.header("origin"), ownOrigin)) {
        throw new RequestFailure(
          403,
          "wrong_origin",
          "Only the page of Satchel itself can change something. If this is that page, set PUBLIC_BASE_URL to its address.",
        );
      }
      if (!BODY_TYPES.has(mediaTypeOf(c.req.header("content-type")))) {
        throw new RequestFailure(415, "unsupported_type", "The request needs a body of JSON.");
      }
    }
    await next();
  };
}

/** Whether nobody else can make this name lead to Satchel. The port says nothing about that. */
function isKnownHost(host: string, publicHostname: string): boolean {
  const [, address, name] = /^(?:\[([^\]]+)\]|([^:[\]]+))(?::\d{1,5})?$/.exec(host) ?? [];
  if (address !== undefined) return isIP(address) === 6;
  if (name === undefined) return false;
  return name === "localhost" || isIP(name) === 4 || name === publicHostname;
}

/** A browser writes both headers itself, so no page can make up what they say about it. */
function isFromOwnPage(
  site: string | undefined,
  origin: string | undefined,
  ownOrigin: string,
): boolean {
  if (site !== undefined) return site === "same-origin";
  return origin !== undefined && origin.toLowerCase() === ownOrigin;
}

/** The type of a body without its parameters. */
export function mediaTypeOf(contentType: string | undefined): string {
  return contentType?.split(";")[0]?.trim().toLowerCase() ?? "";
}
