import { createHash, createHmac, timingSafeEqual } from "node:crypto";

import type { HttpBindings } from "@hono/node-server";
import type { Context as RequestContext } from "hono";
import { deleteCookie, getSignedCookie, setSignedCookie } from "hono/cookie";

import { RequestFailure } from "./failures.ts";

const COOKIE = "satchel_session";
const SESSION_SECONDS = 30 * 24 * 60 * 60;
const MAX_WRONG_TRIES = 5;
const TRIES_MS = 60 * 1000;

export interface SessionOptions {
  /** Null when everybody may use Satchel. */
  readonly password: string | null;
  readonly signingSecret: string;
  readonly publicBaseUrl: string;
  readonly now: () => Date;
}

/**
 * The sessions of people who gave the password (spec §2.4). Nothing about them is stored: the
 * cookie says until when it is valid, and the signature says that Satchel wrote that.
 */
export class Sessions {
  readonly #password: string | null;
  /** Made from the password too, so that a new one ends every session. */
  readonly #key: string;
  readonly #publicUrl: URL;
  readonly #now: () => Date;
  /** When each address gave a wrong password, the oldest first. */
  readonly #wrongTries = new Map<string, readonly number[]>();

  constructor({ password, signingSecret, publicBaseUrl, now }: SessionOptions) {
    this.#password = password;
    this.#key = createHmac("sha256", signingSecret)
      .update(`satchel session\0${password ?? ""}`)
      .digest("hex");
    this.#publicUrl = new URL(publicBaseUrl);
    this.#now = now;
  }

  get hasPassword(): boolean {
    return this.#password !== null;
  }

  /** Refuses a request without a valid session, when one is needed. */
  async assertLoggedIn(c: RequestContext): Promise<void> {
    if (this.#password === null) return;
    const end = await getSignedCookie(c, this.#key, COOKIE);
    if (end && Number(end) > this.#now().getTime()) return;
    throw new RequestFailure(401, "login_required", "Log in to use Satchel.");
  }

  /** Gives the browser a session for the right password. */
  async logIn(c: RequestContext, given: string): Promise<void> {
    if (this.#password === null) return;
    const now = this.#now().getTime();
    this.#forgetOldTries(now);
    const address = addressOf(c);
    const tries = this.#wrongTries.get(address) ?? [];
    const [first] = tries;
    if (first !== undefined && tries.length >= MAX_WRONG_TRIES) {
      const seconds = Math.ceil((first + TRIES_MS - now) / 1000);
      throw new RequestFailure(
        429,
        "too_many_tries",
        `There were too many wrong passwords. Try again in ${seconds} ${seconds === 1 ? "second" : "seconds"}.`,
        { "Retry-After": String(seconds) },
      );
    }
    if (!isSameText(given, this.#password)) {
      this.#wrongTries.set(address, [...tries, now]);
      throw new RequestFailure(401, "wrong_password", "The password is wrong.");
    }
    this.#wrongTries.delete(address);
    const end = String(now + SESSION_SECONDS * 1000);
    await setSignedCookie(c, COOKIE, end, this.#key, {
      httpOnly: true,
      sameSite: "Strict",
      path: "/",
      maxAge: SESSION_SECONDS,
      // A browser would not send such a cookie to the plain address in the home network.
      secure:
        this.#publicUrl.protocol === "https:" &&
        c.req.header("host")?.toLowerCase() === this.#publicUrl.host,
    });
  }

  logOut(c: RequestContext): void {
    deleteCookie(c, COOKIE, { httpOnly: true, sameSite: "Strict", path: "/" });
  }

  #forgetOldTries(now: number): void {
    for (const [address, tries] of this.#wrongTries) {
      const recent = tries.filter((time) => time > now - TRIES_MS);
      if (recent.length === 0) this.#wrongTries.delete(address);
      else this.#wrongTries.set(address, recent);
    }
  }
}

/** Takes the same time wherever two texts differ, and whatever their lengths are. */
function isSameText(a: string, b: string): boolean {
  const digest = (text: string): Buffer => createHash("sha256").update(text).digest();
  return timingSafeEqual(digest(a), digest(b));
}

/** Who is connected. A header about it could be made up, so none is read. */
function addressOf(c: RequestContext): string {
  const { incoming } = c.env as HttpBindings;
  return incoming.socket.remoteAddress ?? "unknown";
}
