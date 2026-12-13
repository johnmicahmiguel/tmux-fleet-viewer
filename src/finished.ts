// The finished rule (see "How grouping works" in the README), used by the collector for the
// Finished tab. The tab is a view only: the viewer never closes a session.

import type { RunRow } from "./conductors.ts";
import type { MergeAnswer } from "./git.ts";

export type FinishedRule = "runs.md" | "git";

export interface FinishedAnswer {
  finished: boolean;
  rule: FinishedRule | null;
  detail: string;
}

/**
 * Rule (a): the conductor marked the row done, merged or cleaned. The status
 * cell is free text, so only its first word counts: "done" and "merged, PR
 * #3" are finished; "parked, shipcheck done" is not.
 */
export function rowMarkedFinished(row: RunRow | null): boolean {
  if (!row) return false;
  return /^(done|merged|cleaned)\b/i.test(row.status.trim());
}

/** Rule (a), else rule (b). No row means not finished (rule (b) needs its branch). */
export function finishedRule(row: RunRow | null, merge: MergeAnswer | null): FinishedAnswer {
  if (!row) return { finished: false, rule: null, detail: "no runs.md row for this session" };
  if (rowMarkedFinished(row)) return { finished: true, rule: "runs.md", detail: `runs.md status: ${row.status}` };
  if (merge?.merged) return { finished: true, rule: "git", detail: merge.reason };
  return { finished: false, rule: null, detail: merge ? merge.reason : "git check pending" };
}
