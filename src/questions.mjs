// The open questions behind the number Ghostex gives for a session. Ghostex tells their words only on the
// computer of the session, so the copy of this extension there draws them, and the others take them
// from its panel, which comes with the sessions of that computer.
import { EXTENSION, readQuestions } from "./ghostex.mjs";

// How soon the questions of a session are read again while their number stays the same.
const AGAIN_MS = 15_000;
// Ghostex has no list of open questions: tags are asked for one by one, and a chat may begin with a high one.
const BATCH = 50;
const MAX_TAG = 500;
// How many tags above the highest known one a repeated read looks at.
const AHEAD = 20;
// A count without open questions, as of a kind that has no tag, must not bring the slow read each time.
const SCAN_MS = 5 * 60_000;
const MAX_SHOWN = 4;

const tagsFrom = (first, count) => Array.from({ length: count }, (_, i) => `Q${first + i}`);
const numberOf = ({ tag }) => Number(tag.slice(1));

/**
 * The newest first, one for a Live page: it opens and is answered as a whole. Ghostex counts each question
 * of a page, but not those it no longer shows among what waits (an old to-do stays open with the number
 * at 0), and doesn't mark them: so only as many as it counts, from the newest.
 */
function toShow({ open, count }) {
  const cards = new Map();
  for (const question of [...open].sort((a, b) => numberOf(a) - numberOf(b)).slice(-count)) {
    const key = question.page?.id ?? question.tag;
    cards.set(key, [...(cards.get(key) ?? []), question]);
  }
  const shown = [...cards.values()].reverse().map(([{ tag, title }, ...others]) => ({ id: tag, title, others: others.length }));
  return shown.length > MAX_SHOWN ? [...shown.slice(0, MAX_SHOWN - 1), { id: "more", rest: shown.length - MAX_SHOWN + 1 }] : shown;
}

/** Resolves to session ref -> its open questions, for the sessions given with their number of questions. */
export function createQuestions({ read = readQuestions, log, now = Date.now }) {
  // ref -> { count, at, last: the highest tag seen, open, scannedAt }. Kept while a session asks nothing: its next question has a higher tag.
  const known = new Map();
  const openOf = (found) => found.filter(({ state }) => state === "open");

  /** Every tag from the first; it takes seconds in a long chat. */
  async function scan(ref) {
    const found = [];
    for (let first = 1; first <= MAX_TAG; first += BATCH) {
      const part = await read(ref, tagsFrom(first, BATCH));
      if (part.length === 0 && found.length > 0) break;
      found.push(...part);
    }
    return found;
  }

  async function update(ref, count) {
    const was = known.get(ref) ?? { open: [], last: 0, scannedAt: -Infinity };
    if (was.count === count && now() - was.at < AGAIN_MS) return;
    let { scannedAt } = was;
    let found = was.last > 0 ? await read(ref, [...was.open.map(({ tag }) => tag), ...tagsFrom(was.last + 1, AHEAD)]) : [];
    if (openOf(found).length === 0 && now() - scannedAt >= SCAN_MS) {
      found = await scan(ref);
      scannedAt = now();
    }
    known.set(ref, { count, at: now(), last: Math.max(was.last, ...found.map(numberOf)), open: openOf(found), scannedAt });
  }

  return async function refresh(asking) {
    const shown = new Map();
    let failure = null;
    for (const [ref, count] of asking) {
      try {
        await update(ref, count);
        shown.set(ref, toShow(known.get(ref)));
      } catch (error) {
        // Not the old words: they may be answered by now.
        failure = error;
      }
    }
    log.change("Тексты вопросов", failure && `не прочитаны: ${failure.message}`);
    return shown;
  };
}

/** The row id by which a copy of this extension on another computer finds the question again. */
export const questionRowId = (key, id) => `q-${key}-${id}`;

/** The questions that the copy of this extension on that computer shows for one of its sessions. */
export function questionsInPanel(panels, sessionId) {
  const blocks = panels?.[EXTENSION]?.sidebar?.document?.blocks;
  const items = Array.isArray(blocks) ? blocks.find(({ id }) => id === "waiting")?.items : null;
  if (!Array.isArray(items)) return [];
  const prefix = questionRowId(sessionId, "");
  return items
    .filter(({ id, title }) => typeof id === "string" && id.startsWith(prefix) && /^(?:Q\d+|more)$/.test(id.slice(prefix.length)) && typeof title === "string")
    .map(({ id, title, trailing }) => ({ id: id.slice(prefix.length), drawn: { title, ...(typeof trailing === "string" ? { trailing } : {}) } }));
}
