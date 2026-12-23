// The MRs the user hid, kept in the extension's data folder: addresses and marks, no titles.
import { normalizeUrl } from "./ghostex.mjs";
import { UNDECIDED } from "./rules.mjs";
import { openStore } from "./store.mjs";

const DAY = 86_400_000;
/** An entry goes when its MR has been out of the lists for this many days. */
export const KEEP_DAYS = 90;

const PASSING = new Set([...UNDECIDED, "approvals_syncing"]);
const isPassing = ({ state, mr }) => (state === "other" || state === "review") && PASSING.has(mr.detailed_merge_status);

/**
 * What an MR looks like now, to notice a change later; null while its discussions are not read. The
 * state counts for own MRs only: the user's own answer also moves a review.
 */
function marksOf(item) {
  const { kind, state, mr } = item;
  // The GitHub list says no more than that something changed.
  if (mr.github) return { at: Date.parse(mr.updatedAt) || 0 };
  if (!mr.summary) return null;
  return { at: mr.summary.othersAt, ...(kind === "own" && !isPassing(item) && { state }) };
}

const isNews = (then, marks) =>
  (then.at !== undefined && marks.at > then.at) || Boolean(then.state && marks.state && marks.state !== "pipeline" && marks.state !== then.state);

const isEntry = (entry) =>
  (entry?.mode === "change" || entry?.mode === "forever") &&
  Number.isFinite(entry.seenAt) &&
  ["undefined", "number"].includes(typeof entry.at) &&
  ["undefined", "string"].includes(typeof entry.state);

export function createHidden({ dir = process.env.GHOSTEX_EXTENSION_DATA_DIR, log = () => {}, now = Date.now } = {}) {
  /** Normalized MR address -> { mode, seenAt, at?, state? } */
  const { entries, save } = openStore({ dir, name: "hidden", title: "Скрытые MR", none: "ничего не скрыто", isEntry, log });

  /** `mode`: "change" until something new happens, "forever" until the user returns it. */
  function hide(item, mode) {
    entries.set(normalizeUrl(item.mr.url), { mode, seenAt: now(), ...(mode === "change" && marksOf(item)) });
    save();
  }

  function unhide(item) {
    if (entries.delete(normalizeUrl(item.mr.url))) save();
  }

  /**
   * Returns the MRs that changed and forgets those long gone. `items` are all MRs of one source after
   * a full read of it; `isOf` tells which addresses that source answers for.
   */
  function settle(items, isOf) {
    let dirty = false;
    const listed = new Set();
    for (const item of items) {
      const url = normalizeUrl(item.mr.url);
      const entry = entries.get(url);
      if (!entry) continue;
      listed.add(url);
      const marks = entry.mode === "change" ? marksOf(item) : null;
      if (marks && isNews(entry, marks)) {
        entries.delete(url);
        log(`Скрытые MR: вернулся ${item.id}`);
        dirty = true;
        continue;
      }
      // Hidden before its discussions were read or while GitLab was checking it: the first answer is the mark.
      const missing = marks && Object.keys(marks).some((key) => entry[key] === undefined);
      if (!missing && now() - entry.seenAt < DAY) continue;
      entries.set(url, { ...marks, ...entry, seenAt: now() });
      dirty = true;
    }
    for (const [url, entry] of entries) {
      if (listed.has(url) || !isOf(url) || now() - entry.seenAt < KEEP_DAYS * DAY) continue;
      entries.delete(url);
      dirty = true;
    }
    if (dirty) save();
  }

  return { entries, hide, unhide, settle };
}
