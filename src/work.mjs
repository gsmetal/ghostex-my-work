// Pure rules of the one list: a work item is an MR with its linked sessions, or a session without
// an MR, and it stands in exactly one group, by whose move it is.
import { normalizeUrl } from "./ghostex.mjs";
import { ownGroup, reviewGroup } from "./rules.mjs";

/** Work with no movement for longer than this many days leaves the main groups. */
export const STALE_DAYS = 90;

const time = (value) => (value ? Date.parse(value) || 0 : 0);

const count = (value) => (Number.isFinite(value) && value > 0 ? Math.floor(value) : 0);
export const pendingQuestions = (session) => Math.max(count(session.pendingQuestionCount), count(session.work?.forYou));
export const isWaitingSession = (session) =>
  session.awaitingAnswer === true || session.awaitingApproval === true || pendingQuestions(session) > 0;

/** "asks" | "working" | "finished" | "idle" | "asleep" */
export function sessionStatus(session) {
  if (isWaitingSession(session)) return "asks";
  if (session.lifecycleState !== "running") return "asleep";
  if (session.activity === "working") return "working";
  return session.activity === "attention" ? "finished" : "idle";
}

/** The part of a row id that names a session: another computer may have a session with the same id. */
export const sessionKey = ({ machine, sessionId }) => (machine ? `${machine}-${sessionId}` : sessionId);

const STATUS_ORDER = ["asks", "working", "finished", "idle", "asleep"];

/** The session a click opens comes first: the one that waits, then works, then the latest. */
const bySession = (a, b) =>
  STATUS_ORDER.indexOf(sessionStatus(a)) - STATUS_ORDER.indexOf(sessionStatus(b)) || time(b.lastActiveAt) - time(a.lastActiveAt);

/** Where the state of an MR puts it when no session decides. */
const MOVE = {
  review: { new: "you", replied: "you", asked: "you", approved: "others", author: "others", open: "others", unknown: "unknown" },
  own: { threads: "you", rebase: "you", failed: "you", ready: "you", pipeline: "others", review: "others", open: "others", other: "others", draft: "drafts" },
};

export function isStale(item, now) {
  return item.lastAt > 0 && now - item.lastAt > STALE_DAYS * 86_400_000;
}

/** "waiting" | "you" | "unknown" | "agents" | "others" | "drafts" | "idle" | "old" | "hidden" */
export function workGroup(item, now) {
  if (item.unstarted) return "waiting";
  const statuses = item.sessions.map(sessionStatus);
  if (statuses.includes("asks")) return "waiting";
  if (item.hidden) return "hidden";
  if (statuses.includes("working")) return "agents";
  if (item.kind === "session") return "idle";
  if (isStale(item, now)) return "old";
  return MOVE[item.kind][item.state];
}

/**
 * Since Ghostex 14.0.0 a thread's question that waits a minute is also counted on its coordinator
 * (its Inbox, Pings), while the thread keeps `awaitingAnswer`. Such a coordinator goes under the work
 * of its thread instead of being one more. The API doesn't say whose question it is, so this holds
 * only while the coordinator has no more questions than threads that ask, and its row always stays.
 */
function joinRelayed(items, sessions) {
  const relayed = new Set();
  for (const item of items) {
    const [coordinator] = item.sessions;
    if (item.kind !== "session" || item.unstarted || coordinator.role !== "coordinator" || coordinator.awaitingAnswer || coordinator.awaitingApproval) continue;
    const asking = new Set(sessions.filter((session) => session.role === "thread" && session.coordinator === coordinator.session && session.awaitingAnswer === true));
    if (pendingQuestions(coordinator) === 0 || pendingQuestions(coordinator) > asking.size) continue;
    const host = items.find((other) => other.sessions.some((session) => asking.has(session)));
    if (!host) continue;
    host.coordinators = [...(host.coordinators ?? []), coordinator];
    relayed.add(item);
  }
  return items.filter((item) => !relayed.has(item));
}

/** The newest change first. Sessions on their own go above: below an MR they would read as its sessions. */
const byTime = (a, b) => (a.kind === "session" ? 0 : 1) - (b.kind === "session" ? 0 : 1) || b.changedAt - a.changedAt;

/** The change whose age the row shows: for a review that was answered, the author's answer. */
const changeOf = (kind, state, mr) => (kind === "review" && state === "replied" ? mr.summary.theirLastAt : time(mr.updatedAt));

const fromPull = (pull) => ({ ...pull, id: `pr-${pull.id}`, github: true });

/**
 * Puts every MR and every session into one group. `links` maps a session ref to the MR addresses
 * it is linked to, `hidden` a normalized MR address to how the user hid it. `otherPulls` are other
 * people's GitHub PRs that nobody asked the user about. `unstarted` maps the ref of a session that
 * got the task of an MR and never began to the address of that MR.
 */
export function buildWork({ reviews = [], own = [], pulls = [], sessions = [], links = new Map(), hidden = new Map(), unstarted = new Map(), now }) {
  const linked = new Map();
  for (const session of sessions) {
    // A coordinator supervises the whole project, not a single MR; keep it as one standalone row.
    if (session.role === "coordinator") continue;
    for (const url of new Set((links.get(session.session) ?? []).map(normalizeUrl))) linked.set(url, [...(linked.get(url) ?? []), session]);
  }
  const taken = new Set();
  const seen = new Set();
  const items = [];
  const add = (kind, state, mr) => {
    const url = normalizeUrl(mr.url);
    // The user's own MR with the user as its reviewer is one piece of work.
    if (seen.has(url)) return;
    seen.add(url);
    const mine = [...(linked.get(url) ?? [])].sort(bySession);
    mine.forEach((session) => taken.add(session.session));
    const lastAt = Math.max(time(mr.updatedAt), mr.summary?.myLastAt ?? 0, mr.summary?.theirLastAt ?? 0, ...mine.map((session) => time(session.lastActiveAt)));
    items.push({ id: mr.github ? mr.id : `mr-${mr.id}`, kind, state, mr, sessions: mine, hidden: hidden.get(url)?.mode, changedAt: changeOf(kind, state, mr), lastAt });
  };
  for (const mr of own) add("own", ownGroup(mr, mr.summary), mr);
  for (const mr of reviews) add("review", mr.summary ? reviewGroup(mr.summary) : "unknown", mr);
  const otherPulls = [];
  for (const pull of pulls) {
    if (pull.mine) add("own", pull.draft ? "draft" : "open", fromPull(pull));
    else if (pull.wantsMe || linked.has(normalizeUrl(pull.url))) add("review", pull.wantsMe ? "asked" : "open", fromPull(pull));
    else otherPulls.push(fromPull(pull));
  }
  for (const session of sessions) {
    if (taken.has(session.session) || (sessionStatus(session) === "asleep" && !unstarted.has(session.session))) continue;
    const at = time(session.lastActiveAt);
    items.push({ id: `s-${sessionKey(session)}`, kind: "session", state: null, mr: null, sessions: [session], unstarted: unstarted.get(session.session), changedAt: at, lastAt: at });
  }
  const groups = { waiting: [], you: [], unknown: [], agents: [], others: [], drafts: [], idle: [], old: [], hidden: [] };
  for (const item of joinRelayed(items, sessions).sort(byTime)) groups[workGroup(item, now)].push(item);
  return { groups, otherPulls };
}

/** At most this many rows stand above the projects, the agents' questions included. */
export const TOP_ROWS = 5;

/** The user's moves for the short list above the projects: the first ones, and how many are left out. */
export function topMoves({ waiting, you }) {
  const room = Math.max(1, TOP_ROWS - waiting.length);
  return { items: you.slice(0, room), rest: Math.max(0, you.length - room) };
}

const TAIL = "Не мержи, не аппрувь и ничего не публикуй в MR без моего подтверждения.";

/**
 * What a new session is asked to do about this MR; null while its state is unknown. `title` is the
 * name of the menu item, `name` the same as a noun, `work` how hard it is for `ghostex coordinator start-thread`.
 */
export function startOffer({ kind, state }, { stateText, since }) {
  if (state === "unknown") return null;
  const offer = (title, name, text, work = "focused") => ({ title, name, text, work });
  if (kind === "review") {
    const rules = "Сначала прочитай описание и все треды. Без моего явного ответа в MR ничего не публикуй, не аппрувь и не мержи: принеси черновик в чат и спроси, что сделать.";
    return since
      ? offer("Запустить повторное ревью", "повторное ревью", `Сделай повторное ревью этого MR, состояние: ${stateText}. Посмотри, что изменилось после моего последнего действия (${since}). ${rules}`)
      : offer("Запустить ревью", "ревью", `Сделай ревью этого MR, состояние: ${stateText}. ${rules}`);
  }
  const mine = `Это мой MR, состояние: ${stateText}.`;
  if (state === "threads") return offer("Разобрать треды", "разбор тредов", `${mine} Разбери треды, предложи правки и черновики ответов. ${TAIL}`);
  if (state === "rebase") return offer("Сделать ребейз", "ребейз", `${mine} Сделай ребейз на целевую ветку локально и покажи итог, пуш только после моего подтверждения. ${TAIL}`, "simple");
  if (state === "failed") return offer("Разобрать пайплайн", "разбор пайплайна", `${mine} Найди причину и предложи правку. ${TAIL}`);
  return offer("Продолжить", "продолжение работы", `${mine} Прочитай описание, треды и диф и скажи, что осталось сделать. ${TAIL}`);
}
