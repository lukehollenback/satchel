import { assertHuman, auditStamp, type Context, touchStamp } from "../context.ts";
import { inTransaction } from "../db/database.ts";
import { LICENSE_TERMS } from "../rules/license-terms.ts";
import { dropInvisible } from "../rules/plain-text.ts";
import {
  BLOCK_REASONS,
  type BlockReason,
  POLICY_VALUES,
  type PolicyConditions,
  type PolicyRules,
} from "../rules/policy.ts";
import { sortNaturally } from "../rules/search-words.ts";
import { foldName } from "../rules/words.ts";
import { EditConflictError, NameTakenError } from "./errors.ts";
import {
  PolicyJudge,
  readPolicies,
  readPolicy,
  readTermsByLicense,
  type StoredPolicy,
} from "./policy-judge.ts";
import { readConsistently } from "./remembered.ts";
import { revisionOf } from "./revision.ts";
import { countAssetsByLicense, type LicenseCount } from "./search.ts";

/** How many assets pass, of all that are not ignored. */
export interface PolicyCounts {
  readonly passing: number;
  readonly total: number;
}

export interface PolicySummary extends StoredPolicy, PolicyCounts {
  /** Changes with the name and the conditions. An edit names the one that the person saw. */
  readonly revision: string;
}

export interface PolicyEffect extends PolicyCounts {
  /** Each reason with the assets that have it, the most frequent first. An asset can have several. */
  readonly blockedBy: readonly { readonly reason: BlockReason; readonly assets: number }[];
}

export interface PolicyDetails extends PolicySummary, PolicyEffect {}

/** Every policy, by name. */
export function listPolicies(ctx: Context): Promise<readonly PolicySummary[]> {
  return readConsistently(ctx, readSummaries);
}

async function readSummaries(ctx: Context): Promise<readonly PolicySummary[]> {
  const policies = await readPolicies(ctx);
  const counts = await countAssetsByLicense(ctx);
  const terms = await readTermsByLicense(ctx);
  return sortNaturally(
    policies.map((policy) => {
      const { passing, total } = addUp(new PolicyJudge(policy, terms), counts);
      return { ...policy, revision: revisionFor(policy), passing, total };
    }),
    (policy) => policy.name,
  );
}

export function getPolicy(ctx: Context, id: string): Promise<PolicyDetails> {
  return readConsistently(ctx, async (tx) => {
    const policy = await readPolicy(tx, id);
    return { ...policy, revision: revisionFor(policy), ...(await readEffect(tx, policy)) };
  });
}

/** What a policy with these conditions would do now. Nothing is saved (AC-L35). */
export function foretellPolicy(ctx: Context, conditions: PolicyConditions): Promise<PolicyEffect> {
  return readConsistently(ctx, (tx) => readEffect(tx, conditions));
}

async function readEffect(ctx: Context, conditions: PolicyConditions): Promise<PolicyEffect> {
  const counts = await countAssetsByLicense(ctx);
  return addUp(new PolicyJudge(conditions, await readTermsByLicense(ctx)), counts);
}

function addUp(judge: PolicyJudge, counts: readonly LicenseCount[]): PolicyEffect {
  let passing = 0;
  let total = 0;
  const blocked = new Map<BlockReason, number>();
  for (const { licenseId, licenseState, count } of counts) {
    const reasons = judge.judge(licenseId, licenseState);
    total += count;
    if (reasons.length === 0) passing += count;
    for (const reason of reasons) blocked.set(reason, (blocked.get(reason) ?? 0) + count);
  }
  const blockedBy = BLOCK_REASONS.flatMap((reason) => {
    const assets = blocked.get(reason);
    return assets === undefined ? [] : [{ reason, assets }];
  }).sort((a, b) => b.assets - a.assets);
  return { passing, total, blockedBy };
}

export interface PolicyInput extends PolicyConditions {
  readonly name: string;
}

/** Adds a policy, and returns its id. */
export async function createPolicy(ctx: Context, input: PolicyInput): Promise<string> {
  assertHuman(ctx, "add a policy");
  return inTransaction(ctx, async (tx) => {
    await assertNameIsFree(tx, input.name);
    const { name, allowUnconfirmed } = input;
    const rules = inOrder(input.rules);
    const id = tx.newId();
    await tx.db
      .insertInto("policies")
      .values({ id, ...toRow({ name, rules, allowUnconfirmed }), is_default: 0, ...auditStamp(tx) })
      .execute();
    await tx.events.record(tx, {
      type: "policy.created",
      entity: "policy",
      entityId: id,
      payload: { name, rules, allowUnconfirmed },
    });
    return id;
  });
}

/** Saves all of a policy as a person saw and changed it (AC-L34). */
export async function editPolicy(
  ctx: Context,
  { id, revision, ...input }: PolicyInput & { readonly id: string; readonly revision: string },
): Promise<void> {
  assertHuman(ctx, "edit a policy");
  await inTransaction(ctx, async (tx) => {
    const policy = await readPolicy(tx, id);
    assertRevision(policy, revision, "nothing was saved");
    await assertNameIsFree(tx, input.name, id);
    const to = { ...input, rules: inOrder(input.rules) };
    if (revisionFor(to) === revision) return;
    await tx.db
      .updateTable("policies")
      .set({ ...toRow(to), ...touchStamp(tx) })
      .where("id", "=", id)
      .execute();
    const { name, rules, allowUnconfirmed } = policy;
    await tx.events.record(tx, {
      type: "policy.edited",
      entity: "policy",
      entityId: id,
      payload: { from: { name, rules, allowUnconfirmed }, to },
    });
  });
}

/** The default policy stays, because something always has to decide (AC-L33). */
export async function deletePolicy(ctx: Context, id: string, revision: string): Promise<void> {
  assertHuman(ctx, "delete a policy");
  await inTransaction(ctx, async (tx) => {
    const policy = await readPolicy(tx, id);
    const { name, rules, allowUnconfirmed } = policy;
    if (policy.isDefault) {
      throw new EditConflictError(
        `The policy "${name}" is the default, so it was not deleted. Make another policy the default first.`,
      );
    }
    assertRevision(policy, revision, "it was not deleted");
    await tx.db.deleteFrom("policies").where("id", "=", id).execute();
    await tx.events.record(tx, {
      type: "policy.deleted",
      entity: "policy",
      entityId: id,
      payload: { name, rules, allowUnconfirmed },
    });
  });
}

export async function makeDefaultPolicy(ctx: Context, id: string): Promise<void> {
  assertHuman(ctx, "choose the default policy");
  await inTransaction(ctx, async (tx) => {
    const policies = await readPolicies(tx);
    const previousId = policies.find((policy) => policy.isDefault)?.id ?? null;
    await readPolicy(tx, id);
    if (previousId === id) return;
    const choose = (isDefault: 0 | 1, policyId: string) =>
      tx.db
        .updateTable("policies")
        .set({ is_default: isDefault, ...touchStamp(tx) })
        .where("id", "=", policyId)
        .execute();
    // The old one first, because there can never be two.
    if (previousId !== null) await choose(0, previousId);
    await choose(1, id);
    await tx.events.record(tx, {
      type: "policy.made_default",
      entity: "policy",
      entityId: id,
      payload: { previousId },
    });
  });
}

/** Two names that differ only in case, spacing or what nobody can see are one for a person. */
async function assertNameIsFree(ctx: Context, name: string, ownId?: string): Promise<void> {
  const keyOf = (text: string) => foldName(dropInvisible(text));
  const taken = (await readPolicies(ctx)).find(
    (policy) => policy.id !== ownId && keyOf(policy.name) === keyOf(name),
  );
  if (taken) throw new NameTakenError("policy", name, taken);
}

function assertRevision(policy: StoredPolicy, shown: string, outcome: string): void {
  if (revisionFor(policy) === shown) return;
  throw new EditConflictError(
    `The policy "${policy.name}" changed since the page was opened, so ${outcome}. Look at it again.`,
  );
}

function revisionFor({ name, rules, allowUnconfirmed }: PolicyInput): string {
  return revisionOf([name, rules, allowUnconfirmed]);
}

const toRow = ({ name, rules, allowUnconfirmed }: PolicyInput) => ({
  name,
  rules: JSON.stringify(rules),
  allow_unconfirmed: allowUnconfirmed ? 1 : 0,
});

/** The same rules always in the same order and once, so that equal ones have one revision. */
function inOrder(rules: PolicyRules): PolicyRules {
  return Object.fromEntries(
    LICENSE_TERMS.flatMap(({ key }) => {
      const accepted = rules[key];
      return accepted ? [[key, POLICY_VALUES.filter((value) => accepted.includes(value))]] : [];
    }),
  );
}
