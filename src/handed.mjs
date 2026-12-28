// The MRs handed over to a coordinator. A coordinator leads many MRs, so it is never linked to one:
// its one question would pull all of them into the group of those that wait for an answer.
import { normalizeUrl } from "./ghostex.mjs";
import { openStore } from "./store.mjs";

// Ghostex may list a session it has just created a little later.
const SETTLE_MS = 2 * 60_000;

const isEntry = (entry) => typeof entry?.session === "string" && /^(?:[\w-]+:)?[\w-]+:[\w-]+$/.test(entry.session) && Number.isFinite(entry.at);

export function createHanded({ dir = process.env.GHOSTEX_EXTENSION_DATA_DIR, log = () => {}, now = Date.now } = {}) {
  /** Normalized MR address -> { session, at } */
  const { entries, save } = openStore({ dir, name: "handed", title: "Переданные MR", none: "отметок «у координатора» нет", isEntry, log });

  function add(url, session) {
    entries.set(normalizeUrl(url), { session, at: now() });
    save();
  }

  /** The task went on to another session. The time stays: it tells which sessions began after the click. */
  function move(url, session) {
    entries.set(normalizeUrl(url), { ...entries.get(normalizeUrl(url)), session });
    save();
  }

  /**
   * Drops the marks that no longer hold: the MR has a session of its own, its coordinator is gone, or
   * it left the lists. `isGone` tells whether a session is surely not there any more; `isOf` tells which addresses a source that was just read in full answers for.
   */
  function settle({ items, isGone, isOf }) {
    const listed = new Map(items.map((item) => [normalizeUrl(item.mr.url), item]));
    let dirty = false;
    for (const [url, { session, at }] of entries) {
      const item = listed.get(url);
      const gone = isGone(session) && now() - at > SETTLE_MS;
      if (!(item?.sessions.length > 0) && !gone && (item || !isOf(url))) continue;
      entries.delete(url);
      dirty = true;
    }
    if (dirty) save();
  }

  return { entries, add, move, settle };
}
