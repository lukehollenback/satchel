import { auditStamp, type Context } from "../context.ts";

interface TermSeed {
  readonly key: string;
  readonly question: string;
}

interface LicenseSeed {
  readonly slug: string;
  readonly name: string;
  readonly spdxId: string;
  readonly url: string;
  readonly yes: readonly string[];
  readonly no: readonly string[];
  readonly notes?: Readonly<Record<string, string>>;
}

const TERMS: readonly TermSeed[] = [
  { key: "commercial_use", question: "Can it ship in a commercial product?" },
  { key: "modification", question: "Can it be modified?" },
  { key: "attribution_required", question: "Must the creator be credited?" },
  {
    key: "redistribute_source",
    question: "Can the raw files be redistributed, for example in a public repo?",
  },
  { key: "resale_as_asset", question: "Can it be resold inside another asset pack or template?" },
  { key: "ai_training", question: "Can it be used to train AI models?" },
  {
    key: "ai_generation_input",
    question: "Can it be used as input or reference for AI generation?",
  },
  { key: "engine_restricted", question: "Is use limited to particular engines?" },
  { key: "seat_limited", question: "Is the license per seat?" },
  { key: "project_limited", question: "Is it limited to a number of projects?" },
];

const CC_BY_YES = [
  "commercial_use",
  "modification",
  "attribution_required",
  "redistribute_source",
  "resale_as_asset",
];
const CC_BY_NO = ["engine_restricted", "seat_limited", "project_limited"];

const LICENSES: readonly LicenseSeed[] = [
  {
    slug: "cc0-1.0",
    name: "CC0 1.0",
    spdxId: "CC0-1.0",
    url: "https://creativecommons.org/publicdomain/zero/1.0/",
    yes: [
      "commercial_use",
      "modification",
      "redistribute_source",
      "resale_as_asset",
      "ai_training",
      "ai_generation_input",
    ],
    no: ["attribution_required", "engine_restricted", "seat_limited", "project_limited"],
  },
  {
    slug: "cc-by-4.0",
    name: "CC BY 4.0",
    spdxId: "CC-BY-4.0",
    url: "https://creativecommons.org/licenses/by/4.0/",
    yes: CC_BY_YES,
    no: CC_BY_NO,
  },
  {
    slug: "cc-by-sa-4.0",
    name: "CC BY-SA 4.0",
    spdxId: "CC-BY-SA-4.0",
    url: "https://creativecommons.org/licenses/by-sa/4.0/",
    yes: CC_BY_YES,
    no: CC_BY_NO,
    notes: { modification: "Adaptations must use the same license." },
  },
  {
    slug: "ofl-1.1",
    name: "SIL Open Font License 1.1",
    spdxId: "OFL-1.1",
    url: "https://openfontlicense.org/open-font-license-official-text/",
    yes: CC_BY_YES,
    no: CC_BY_NO,
    notes: {
      attribution_required: "The copyright notice and license must accompany the font files.",
      resale_as_asset: "Fonts may be bundled but not sold by themselves.",
    },
  },
  {
    slug: "mit",
    name: "MIT License",
    spdxId: "MIT",
    url: "https://opensource.org/license/mit",
    yes: CC_BY_YES,
    no: CC_BY_NO,
    notes: { attribution_required: "The copyright and license notice must be included." },
  },
];

const OWNER_ROLE = "owner";

/** Seeds reference data. Safe to run on every start: existing rows are left alone. */
export async function seedDatabase(ctx: Context): Promise<void> {
  for (const term of TERMS) {
    await ctx.db
      .insertInto("term_definitions")
      .values({ id: ctx.newId(), ...term, ...auditStamp(ctx) })
      .onConflict((conflict) => conflict.column("key").doNothing())
      .execute();
  }

  for (const license of LICENSES) {
    await ctx.db
      .insertInto("licenses")
      .values({
        id: ctx.newId(),
        slug: license.slug,
        name: license.name,
        spdx_id: license.spdxId,
        url: license.url,
        is_curated: 1,
        ...auditStamp(ctx),
      })
      .onConflict((conflict) => conflict.column("slug").doNothing())
      .execute();
    const row = await ctx.db
      .selectFrom("licenses")
      .select("id")
      .where("slug", "=", license.slug)
      .executeTakeFirstOrThrow();
    for (const term of TERMS) {
      const value = license.yes.includes(term.key)
        ? "yes"
        : license.no.includes(term.key)
          ? "no"
          : "unknown";
      await ctx.db
        .insertInto("license_terms")
        .values({
          id: ctx.newId(),
          license_id: row.id,
          term_key: term.key,
          value,
          note: license.notes?.[term.key] ?? null,
          source_text: null,
          ...auditStamp(ctx),
        })
        .onConflict((conflict) => conflict.columns(["license_id", "term_key"]).doNothing())
        .execute();
    }
  }

  const owner = await ctx.db
    .selectFrom("users")
    .select("id")
    .where("role", "=", OWNER_ROLE)
    .executeTakeFirst();
  if (!owner) {
    await ctx.db
      .insertInto("users")
      .values({ id: ctx.newId(), display_name: "Owner", role: OWNER_ROLE, ...auditStamp(ctx) })
      .execute();
  }
}
