import { z } from "zod";

import { type Context, IMPORTER, withActor } from "../context.ts";
import { inTransaction } from "../db/database.ts";
import type { JobRunnerOptions, JobStart } from "../jobs/job-runner.ts";
import { MAX_JOB_STARTS } from "../query/jobs.ts";
import { addLicenseCopy } from "../query/license-copies.ts";
import {
  type FailedVisit,
  findPageToCopy,
  LICENSE_COPY_JOB,
  recordVisit,
} from "../query/license-copy-jobs.ts";
import { cleanText, dropInvisible } from "../rules/plain-text.ts";
import { isWebAddress } from "../rules/web-address.ts";
import { mediaTypeOf, toPlainText } from "./page-text.ts";
import { PageFailedError, type PageReader, PageRefusedError } from "./read-page.ts";

/** Fewer characters are a sign-in form or an error, and no license. */
const MIN_TEXT_LENGTH = 200;
const MAX_REASON_LENGTH = 200;
const INTERRUPTED = `Satchel was interrupted ${MAX_JOB_STARTS} times while it read the page.`;

/** Visits have places of their own, so that slow pages hold up no import (AC-L25). */
export const PAGES_ASIDE: NonNullable<JobRunnerOptions["aside"]> = {
  types: [LICENSE_COPY_JOB],
  concurrency: 4,
};

const payloadSchema = z.object({ licenseId: z.string(), isRequested: z.boolean().default(false) });

/** What a visit came to. A reason means that a person is needed. */
export interface VisitOutcome {
  readonly name: string;
  readonly url: string;
  readonly reason: string | null;
}

/**
 * Makes the handler that saves the page of a license as a copy (spec §7.1). A page that refuses or
 * fails is no failed job. Its reason is stored, and a person is asked for the text. Without a
 * reader nothing is read or stored. It resolves to null when there was nothing to do.
 */
export function createLicenseCopyHandler(
  ctx: Context,
  readPage: PageReader | null,
): (payload: unknown, start: JobStart) => Promise<VisitOutcome | null> {
  const importer = withActor(ctx, IMPORTER);
  return async (payload, { attempts, signal = new AbortController().signal }) => {
    const request = payloadSchema.parse(payload);
    const { licenseId } = request;
    if (readPage === null) return null;
    const page = await findPageToCopy(importer, request);
    if (page === null) return null;
    const { name, url } = page;
    const found: PageCopy | FailedVisit =
      attempts > MAX_JOB_STARTS
        ? { url, outcome: "failed", reason: INTERRUPTED }
        : await visit(readPage, url, signal);
    return inTransaction(importer, async (tx) => {
      // The page took a while, and meanwhile a person may have added the text.
      if ((await findPageToCopy(tx, request))?.url !== url) return null;
      if ("reason" in found) {
        await recordVisit(tx, licenseId, found);
        return { name, url, reason: found.reason };
      }
      const { isNew } = await addLicenseCopy(tx, { licenseId, source: "web_page", ...found });
      const outcome = isNew ? "saved" : "unchanged";
      await recordVisit(tx, licenseId, { url: found.url, outcome, reason: null });
      return { name, url, reason: null };
    });
  };
}

interface PageCopy {
  readonly url: string;
  readonly mediaType: string;
  readonly text: string;
}

async function visit(
  readPage: PageReader,
  url: string,
  signal: AbortSignal,
): Promise<PageCopy | FailedVisit> {
  try {
    const page = await readPage(url, signal);
    const text = toPlainText(page.body, page.mediaType);
    if (text === null || dropInvisible(text).trim().length < MIN_TEXT_LENGTH) {
      return { url, outcome: "refused", reason: "The page holds almost no text." };
    }
    // A redirect can lead to an address that nobody could store in any other way.
    const foundAt = isWebAddress(page.url) ? page.url : url;
    return { url: foundAt, mediaType: mediaTypeOf(page.mediaType), text };
  } catch (error) {
    // Satchel is stopping, which says nothing about the page.
    if (signal.aborted) throw signal.reason;
    if (error instanceof PageRefusedError) {
      return { url, outcome: "refused", reason: shorten(error.reason) };
    }
    const reason = error instanceof PageFailedError ? error.reason : "The page could not be read.";
    return { url, outcome: "failed", reason: shorten(reason) };
  }
}

/** A reason as it is stored and printed, on one line and never longer than a sentence or two. */
function shorten(reason: string): string {
  const line = cleanText(reason).replace(/\s+/g, " ").trim();
  // The cut can go through the middle of a character, which then goes as a whole.
  return line.slice(0, MAX_REASON_LENGTH).replace(/\p{Cs}$/u, "");
}
