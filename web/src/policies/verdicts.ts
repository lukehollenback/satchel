/** Where the contract has what a policy makes of something, in every answer that a policy can be asked with. */
const VERDICTS: ReadonlySet<string> = new Set(["policy", "allowed", "blockedBy"]);

const stripped = new WeakMap<object, unknown>();

/** The same answer as without a policy. It is the same object each time, so nothing is drawn twice. */
export function withoutVerdicts<T>(answer: T): T {
  if (typeof answer !== "object" || answer === null) return answer;
  const known = stripped.get(answer);
  if (known !== undefined) return known as T;
  const left = Array.isArray(answer)
    ? answer.map(withoutVerdicts)
    : Object.fromEntries(
        Object.entries(answer).map(([name, value]) => [
          name,
          VERDICTS.has(name) ? null : withoutVerdicts(value),
        ]),
      );
  stripped.set(answer, left);
  return left as T;
}

/**
 * What can be shown of the answer to another question until there is one to this question. What it
 * says about a policy counts only when that is the policy of both (AC-U211). What was chosen by the
 * result of another policy is nothing to show at all, because each number of it is about that one.
 */
export function lastAnswerFor<T>(asked: string, lastAsked: string, last: T): T | undefined {
  const [now, before] = [new URLSearchParams(asked), new URLSearchParams(lastAsked)];
  if (now.get("policy") === before.get("policy")) return last;
  return before.has("policyResult") ? undefined : withoutVerdicts(last);
}
