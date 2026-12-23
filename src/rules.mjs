// Pure grouping rules: whose move a review is, and the next step for an own MR.
// Input is what the GitLab API returns; nothing here talks to the network.

const time = (value) => (value ? Date.parse(value) || 0 : 0);

const PUSH = /^added \d+ commits?\b/;
const MY_SYSTEM_ACTION = /^(?:(?:un)?approved this merge request|requested changes|left review comments|resolved all threads|added \d+ commits?\b)/;
const READY = /^marked this merge request as \*\*ready\*\*/;

function asksReviewFrom(body, username) {
  if (!body.startsWith("requested review from ")) return false;
  const asked = body.split(/\s+and removed review request/)[0];
  return asked.split(/[\s,]+/).includes(`@${username}`);
}

/**
 * When anyone but the user last pushed, commented, closed a thread, marked the MR ready or asked the
 * user for a review. Labels, assignees and the like don't count, nor does what the user did.
 */
function othersAt(discussions, me) {
  const times = discussions.flatMap(({ notes = [] }) => notes).flatMap((note) => [
    note.author?.id !== me.id && (!note.system || PUSH.test(note.body) || READY.test(note.body) || asksReviewFrom(note.body, me.username)) ? time(note.created_at) : 0,
    note.resolved_by && note.resolved_by.id !== me.id ? time(note.resolved_at) : 0,
  ]);
  return times.reduce((latest, at) => Math.max(latest, at), 0);
}

/** What a review MR's approvals and discussions say, reduced to what the rules need. */
export function summarizeReview({ authorId, approvals, discussions, me }) {
  let mine = 0;
  let theirs = { at: 0, kind: null };
  const their = (at, kind) => {
    if (at > theirs.at) theirs = { at, kind };
  };
  for (const { notes = [] } of discussions) {
    for (const note of notes) {
      const at = time(note.created_at);
      const byMe = note.author?.id === me.id;
      const byAuthor = note.author?.id === authorId;
      if (byMe) {
        if (!note.system || MY_SYSTEM_ACTION.test(note.body)) mine = Math.max(mine, at);
      } else if (!note.system) {
        if (byAuthor) their(at, "reply");
      } else if (PUSH.test(note.body)) {
        their(at, "push");
      } else if (READY.test(note.body)) {
        their(at, "ready");
      } else if (asksReviewFrom(note.body, me.username)) {
        their(at, "request");
      }
      if (note.resolved_by?.id === me.id) mine = Math.max(mine, time(note.resolved_at));
      else if (note.resolved_by && note.resolved_by.id === authorId) their(time(note.resolved_at), "resolved");
    }
  }
  const approval = (approvals.approved_by ?? []).find((entry) => entry.user?.id === me.id);
  if (approval) mine = Math.max(mine, time(approval.approved_at));
  return { approvedByMe: Boolean(approval), myLastAt: mine, theirLastAt: theirs.at, theirLastKind: theirs.kind, othersAt: othersAt(discussions, me) };
}

/** "new" | "replied" | "approved" | "author" */
export function reviewGroup(summary) {
  if (summary.approvedByMe) return "approved";
  if (!summary.myLastAt) return "new";
  return summary.theirLastAt > summary.myLastAt ? "replied" : "author";
}

/** Open threads of an own MR: all of them, and those where someone else had the last word. */
export function summarizeThreads({ discussions, me }) {
  let open = 0;
  let toAnswer = 0;
  for (const { notes = [] } of discussions) {
    if (!notes.some((note) => note.resolvable && !note.resolved)) continue;
    open++;
    const last = notes.filter((note) => !note.system).at(-1);
    if (last && last.author?.id !== me.id) toAnswer++;
  }
  return { open, toAnswer, othersAt: othersAt(discussions, me) };
}

export const UNDECIDED = new Set(["unchecked", "checking", "preparing", "cannot_be_merged_recheck"]);
const REBASE = new Set(["need_rebase", "conflict", "broken_status"]);
const PIPELINE = new Set(["ci_still_running", "status_checks_must_pass"]);
const REVIEW = new Set(["not_approved", "approvals_syncing", "discussions_not_resolved"]);

/** "threads" | "draft" | "rebase" | "ready" | "failed" | "pipeline" | "review" | "other" */
export function ownGroup(mr, threads) {
  const status = mr.detailed_merge_status;
  // An unanswered thread comes first: GitLab hides it behind draft, rebase or approval.
  if (threads?.toAnswer > 0 || status === "requested_changes") return "threads";
  if (mr.draft) return "draft";
  if (mr.has_conflicts || REBASE.has(status)) return "rebase";
  if (status === "mergeable") return "ready";
  if (status === "ci_must_pass") return "failed";
  if (PIPELINE.has(status)) return "pipeline";
  // Threads not read yet: GitLab says some are open, but not who had the last word.
  if (status === "discussions_not_resolved" && !threads) return "other";
  if (REVIEW.has(status)) return "review";
  return "other";
}
