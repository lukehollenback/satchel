/** Where the contract has what a policy makes of something, in every answer that a policy can be asked with. */
const VERDICTS: ReadonlySet<string> = new Set(["policy", "allowed", "blockedBy"]);

const stripped = new WeakMap<object, unknown>();

/** The same answer as without a policy. It is the same object each time, so nothing is drawn twice. */
function withoutVerdicts<T>(answer: T): T {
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
 * What can be shown of the last answer when there is none to this question, because it is under way or
 * has failed. What it says about a policy counts only when that is the policy of both, and not after a
 * failure, because the policy can be another one by now (AC-U211). What was chosen by a result is
 * nothing to show beside a policy at all then, because each number of it is about that result.
 */
export function lastAnswerFor<T>(
  asked: string,
  lastAsked: string,
  last: T,
  hasFailed: boolean,
): T | undefined {
  const [now, before] = [new URLSearchParams(asked), new URLSearchParams(lastAsked)];
  if (!before.has("policy")) return last;
  if (now.get("policy") === before.get("policy") && !hasFailed) return last;
  return now.has("policy") && before.has("policyResult") ? undefined : withoutVerdicts(last);
}
