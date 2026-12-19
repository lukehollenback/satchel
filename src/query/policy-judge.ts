import type { Context } from "../context.ts";
import type { LicenseTermKey, LicenseTermValue } from "../rules/license-terms.ts";
import { type BlockReason, evaluatePolicy, type PolicyConditions } from "../rules/policy.ts";
import { NotFoundError } from "./errors.ts";
import { LICENSE_STATES } from "./licenses.ts";

export interface StoredPolicy extends PolicyConditions {
  readonly id: string;
  readonly name: string;
  readonly isDefault: boolean;
}

/** Every policy, or only this one, in no order that means anything. */
export async function readPolicies(ctx: Context, id?: string): Promise<readonly StoredPolicy[]> {
  const rows = await ctx.db
    .selectFrom("policies")
    .select(["id", "name", "rules", "allow_unconfirmed", "is_default"])
    .$if(id !== undefined, (query) => query.where("id", "=", id ?? ""))
    .execute();
  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    rules: JSON.parse(row.rules) as StoredPolicy["rules"],
    allowUnconfirmed: row.allow_unconfirmed === 1,
    isDefault: row.is_default === 1,
  }));
}

export async function readPolicy(ctx: Context, id: string): Promise<StoredPolicy> {
  const [policy] = await readPolicies(ctx, id);
  if (!policy) throw new NotFoundError("policy", id);
  return policy;
}

/** The answers of each license, by its id. */
export type TermsByLicense = ReadonlyMap<
  string,
  Readonly<Partial<Record<LicenseTermKey, LicenseTermValue>>>
>;

export async function readTermsByLicense({ db }: Context): Promise<TermsByLicense> {
  const rows = await db
    .selectFrom("license_terms")
    .select(["license_id", "term_key", "value"])
    .execute();
  return new Map(
    [...Map.groupBy(rows, (row) => row.license_id)].map(([id, terms]) => [
      id,
      Object.fromEntries(terms.map((term) => [term.term_key, term.value])),
    ]),
  );
}

/**
 * What a policy says about the licenses of the library. The result for an asset follows only from
 * the license that applies to it and its state there, so each pair is decided once.
 */
export class PolicyJudge {
  readonly #conditions: PolicyConditions;
  readonly #terms: TermsByLicense;
  readonly #results = new Map<string, readonly BlockReason[]>();

  constructor(conditions: PolicyConditions, terms: TermsByLicense) {
    this.#conditions = conditions;
    this.#terms = terms;
  }

  /** What blocks an asset under this license, or nothing. */
  judge(licenseId: string | null, state: string): readonly BlockReason[] {
    const key = keyOf(licenseId, state);
    const known = this.#results.get(key);
    if (known) return known;
    const license =
      // A license that was added since the terms were read has none yet, so it blocks.
      licenseId === null ? null : { state, terms: this.#terms.get(licenseId) ?? {} };
    const result = evaluatePolicy(this.#conditions, license);
    this.#results.set(key, result);
    return result;
  }

  allows(licenseId: string | null, state: string): boolean {
    return this.judge(licenseId, state).length === 0;
  }

  /** Each license and state that passes, as SQL writes them: the id or nothing, a space, the state. */
  listAllowed(): readonly string[] {
    return [null, ...this.#terms.keys()].flatMap((id) =>
      LICENSE_STATES.filter((state) => this.allows(id, state)).map((state) => keyOf(id, state)),
    );
  }
}

const keyOf = (licenseId: string | null, state: string): string => `${licenseId ?? ""} ${state}`;

/** A policy with what it says about every license. */
export interface OpenPolicy {
  readonly id: string;
  readonly name: string;
  readonly judge: PolicyJudge;
}

export async function openPolicy(ctx: Context, id: string): Promise<OpenPolicy> {
  const policy = await readPolicy(ctx, id);
  const judge = new PolicyJudge(policy, await readTermsByLicense(ctx));
  return { id, name: policy.name, judge };
}

/** What a page shows about a pack or an asset under a policy. */
export interface PolicyResult {
  readonly id: string;
  readonly name: string;
  /** Empty when it is allowed. */
  readonly blockedBy: readonly BlockReason[];
}
