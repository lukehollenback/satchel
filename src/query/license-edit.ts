import type { Selectable } from "kysely";

import { assertHuman, type Context, touchStamp } from "../context.ts";
import { inTransaction } from "../db/database.ts";
import type { LicensesTable } from "../db/schema.ts";
import { assertNoProblems, assertSeen, type Change, findChanges, pickColumns } from "./edits.ts";
import { dropFormerName, keepFormerName } from "./former-names.ts";
import {
  assertNameIsFree,
  describeAddressProblem,
  type LicenseTermChanges,
  readLicense,
} from "./license-admin.ts";
import {
  enqueueNewLicenseCopies,
  enqueueVisitToNewAddress,
  type PageReading,
} from "./license-copy-jobs.ts";
import { moveToLocalCopy } from "./license-local-copy.ts";

/** What a license says about itself, apart from its terms. */
export interface LicenseFacts {
  readonly name: string;
  readonly version: string | null;
  readonly publisher: string | null;
  readonly spdxId: string | null;
  readonly url: string | null;
  /** What to write where the creator has to be credited. */
  readonly creditText: string | null;
}

/** Changes to a license, as a person saw it. */
export interface LicenseEdit {
  readonly licenseId: string;
  /** The `editRevision` of the license that was shown. */
  readonly revision: string;
  readonly details?:
    | { readonly [K in keyof LicenseFacts]?: LicenseFacts[K] | undefined }
    | undefined;
  readonly terms?: LicenseTermChanges | undefined;
}

const COLUMNS = {
  name: "name",
  version: "version",
  publisher: "publisher",
  spdxId: "spdx_id",
  url: "url",
  creditText: "credit_text",
} as const satisfies Readonly<Record<keyof LicenseFacts, keyof LicensesTable>>;

/**
 * Changes details and terms of a license, and returns the id of the license that now has them. That
 * is a new local copy when the license is curated, and everything that had the curated one moves to
 * it (AC-L6). Confirmations stay, because only a person can come here (spec §7). An edit from a
 * page that is out of date is refused, so that it cannot undo a newer one (AC-L21). It can queue a
 * visit to the page of the license, so the caller must wake the runner afterwards.
 */
export async function editLicense(
  ctx: Context,
  { licenseId: id, revision, details = {}, terms = {} }: LicenseEdit,
  reading: PageReading,
): Promise<string> {
  assertHuman(ctx, "edit a license");
  return inTransaction(ctx, async (tx) => {
    const { license, summary, facts, editRevision } = await readLicense(tx, id);
    assertSeen(`The license "${license.name}"`, editRevision, revision);
    const changes = findChanges(facts, details);
    const termChanges = findTermChanges(summary.terms, terms);
    if (changes.size + termChanges.length === 0) return id;
    const name = changes.get("name")?.to as string | undefined;
    const url = changes.get("url");
    const urlProblem = describeAddressProblem(url?.to as string | null | undefined);
    assertNoProblems(urlProblem === null ? {} : { url: urlProblem });
    // A curated license keeps its name, so its local copy cannot have the same one.
    if (name !== undefined) await assertNameIsFree(tx, name, summary.isCurated ? null : id);

    const columns = pickColumns(changes, COLUMNS) as Partial<
      Pick<Selectable<LicensesTable>, (typeof COLUMNS)[keyof LicenseFacts]>
    >;
    const holderId = summary.isCurated
      ? await moveToLocalCopy(
          tx,
          { id, name, values: { ...license, ...columns } },
          Object.fromEntries(summary.terms.map(({ key, ...term }) => [key, term])),
        )
      : id;
    if (holderId === id && changes.size > 0) {
      await tx.db
        .updateTable("licenses")
        .set({ ...columns, ...touchStamp(tx) })
        .where("id", "=", id)
        .execute();
      if (name !== undefined) {
        await keepFormerName(tx, "license", license.name, id);
        await dropFormerName(tx, "license", name);
      }
    }
    for (const { key, to } of termChanges) {
      await tx.db
        .updateTable("license_terms")
        .set({ value: to.value, note: to.note, source_text: to.sourceText, ...touchStamp(tx) })
        .where("license_id", "=", holderId)
        .where("term_key", "=", key)
        .execute();
    }
    await tx.events.record(tx, {
      type: "license.edited",
      entity: "license",
      entityId: holderId,
      payload: {
        copiedFrom: holderId === id ? null : id,
        fields: [...changes.keys(), ...termChanges.map(({ key }) => key)],
        details: Object.fromEntries(changes),
        terms: Object.fromEntries(termChanges.map(({ key, from, to }) => [key, { from, to }])),
      },
    });
    if (url) await enqueueVisitToNewAddress(tx, holderId, reading);
    // A visit that waits for the curated license finds no pack there any more.
    else if (holderId !== id) await enqueueNewLicenseCopies(tx, { licenseId: holderId }, reading);
    return holderId;
  });
}

type TermViews = Awaited<ReturnType<typeof readLicense>>["summary"]["terms"];

/** The terms that are not as given. A note that is left out stays, and an empty one removes it. */
function findTermChanges(terms: TermViews, given: LicenseTermChanges) {
  return terms.flatMap(({ key, value, note, sourceText }) => {
    const wanted = given[key];
    if (!wanted) return [];
    const to = {
      value: wanted.value,
      note: wanted.note === undefined ? note : wanted.note || null,
      // The quote supported the old value, and beside another one it could contradict it.
      sourceText: wanted.value === value ? sourceText : null,
    };
    if (to.value === value && to.note === note) return [];
    return [{ key, from: { value, note, sourceText }, to } satisfies Change & { key: string }];
  });
}
