import { auditStamp, type Context } from "../context.ts";
import { LICENSE_TERMS } from "../rules/license-terms.ts";
import type { PolicyRules } from "../rules/policy.ts";

interface LicenseSeed {
  readonly slug: string;
  readonly name: string;
  readonly spdxId: string;
  readonly url: string;
  readonly yes: readonly string[];
  readonly no: readonly string[];
  readonly notes?: Readonly<Record<string, string>>;
}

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

const COMMERCIAL: PolicyRules = { commercial_use: ["yes"], modification: ["yes"] };

/** The first one is the default. The terms of each are in the order of `LICENSE_TERMS`. */
const POLICIES: readonly { readonly name: string; readonly rules: PolicyRules }[] = [
  { name: "Commercial Game", rules: COMMERCIAL },
  {
    name: "Commercial, No Attribution",
    rules: { ...COMMERCIAL, attribution_required: ["no"] },
  },
  { name: "Open-Source Repo", rules: { ...COMMERCIAL, redistribute_source: ["yes"] } },
  { name: "AI Training", rules: { ai_training: ["yes"] } },
];

const OWNER_ROLE = "owner";

/** Seeds reference data. Safe to run on every start: existing rows are left alone. */
export async function seedDatabase(ctx: Context): Promise<void> {
  for (const { key, question } of LICENSE_TERMS) {
    await ctx.db
      .insertInto("term_definitions")
      .values({ id: ctx.newId(), key, question, ...auditStamp(ctx) })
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
    for (const term of LICENSE_TERMS) {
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

  // One of them is always there, so a library without any never had them. What a person changed or
  // deleted stays as it is (AC-L36).
  if (!(await ctx.db.selectFrom("policies").select("id").limit(1).executeTakeFirst())) {
    await ctx.db
      .insertInto("policies")
      .values(
        POLICIES.map(({ name, rules }, index) => ({
          id: ctx.newId(),
          name,
          rules: JSON.stringify(rules),
          allow_unconfirmed: 0,
          is_default: index === 0 ? 1 : 0,
          ...auditStamp(ctx),
        })),
      )
      .execute();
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
