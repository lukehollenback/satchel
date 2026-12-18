import type { Context } from "../../src/context.ts";
import { PageFailedError, type PageReader } from "../../src/licenses/read-page.ts";
import { licensePage } from "./web-server.ts";

export interface FakeReader {
  readonly readPage: PageReader;
  /** Every address that was asked for, in order. */
  readonly asked: readonly string[];
}

/** A reader that gives a page for each address, or what `answer` makes of it. */
export function fakeReader(answer: (url: string) => string | Error = () => "Terms."): FakeReader {
  const asked: string[] = [];
  return {
    asked,
    readPage: async (url) => {
      asked.push(url);
      const page = answer(url);
      if (page instanceof Error) throw page;
      return { url, mediaType: "text/html; charset=utf-8", body: Buffer.from(licensePage(page)) };
    },
  };
}

/** A reader for tests in which nothing may be read. */
export const NO_READER: PageReader = async (url) => {
  throw new PageFailedError(`The test did not expect that "${url}" is read.`);
};

export function copyRows(ctx: Context) {
  return ctx.db.selectFrom("license_copies").selectAll().orderBy("id").execute();
}

export function attemptRows(ctx: Context) {
  return ctx.db.selectFrom("license_copy_attempts").selectAll().orderBy("id").execute();
}

export function jobRows(ctx: Context, type: string) {
  return ctx.db.selectFrom("jobs").selectAll().where("type", "=", type).orderBy("id").execute();
}
