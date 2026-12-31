// Draws the panel document (schemas/ghostex-sidebar-panel.schema.json) from the state.
import { EXTENSION, normalizeUrl } from "./ghostex.mjs";
import { allLinks, allSessions, coordinatorIn, isHelper, machineById, machineIdOf, targetOf } from "./machines.mjs";
import { questionRowId } from "./questions.mjs";
import { pageRepo, projectFor } from "./repos.mjs";
import { UNDECIDED } from "./rules.mjs";
import { buildWork, isWaitingSession, pendingQuestions, sessionKey, sessionStatus, startOffer, topMoves } from "./work.mjs";

// Ghostex takes 64 KiB; leave some room.
const MAX_BYTES = 60 * 1024;
const MAX_ITEMS = 200;

export function plural(n, one, few, many) {
  const tens = n % 100;
  const ones = n % 10;
  if (tens > 10 && tens < 20) return many;
  return ones === 1 ? one : ones > 1 && ones < 5 ? few : many;
}

export const clip = (text, max = 120) => {
  const chars = [...String(text).replace(/\s+/g, " ").trim()];
  return chars.length > max ? `${chars.slice(0, max - 1).join("")}…` : chars.join("") || "Без названия";
};

/** Takes a date string or milliseconds. A time a little ahead of this clock counts as now. */
export function ago(value, now) {
  const minutes = Math.floor((now - (typeof value === "number" ? value : Date.parse(value))) / 60_000);
  if (Number.isNaN(minutes)) return "";
  if (minutes < 1) return "только что";
  if (minutes < 60) return `${minutes} мин`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours} ч` : `${Math.floor(hours / 24)} дн`;
}

const clock = (at, now) => {
  const date = new Date(at);
  const hhmm = `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
  return date.toDateString() === new Date(now).toDateString()
    ? hhmm
    : `${String(date.getDate()).padStart(2, "0")}.${String(date.getMonth() + 1).padStart(2, "0")} ${hhmm}`;
};

/** For the first message of a session, which is read later and out of the panel: always with the year. */
const fullTime = (at) => new Date(at).toLocaleString("ru-RU", { dateStyle: "short", timeStyle: "short" });

const drop = (object) => Object.fromEntries(Object.entries(object).filter(([, value]) => value !== undefined && value !== ""));

function problemRow(id, name, source, now) {
  if (!source.error) return [];
  return [{
    id: `${id}-problem`,
    icon: "alert-triangle",
    title: clip(`${name}: ${source.error}`),
    subtitle: source.okAt ? `Показаны данные на ${clock(source.okAt, now)}` : source.data ? "Прочитано не всё" : "Данных пока нет",
  }];
}

// The states in short words: they stand on the right and take their width from the title.
const THEIR_MOVE = { push: "новый пуш", reply: "ответ", ready: "снят Draft", request: "просят ревью", resolved: "треды закрыты" };
const REVIEW_STATE = { new: "новое", replied: "ответ", approved: "одобрено", author: "ход автора", unknown: "выясняю", asked: "просят ревью", open: "открыт" };
const OWN_STATE = { ready: "к мержу", rebase: "ребейз", failed: "пайплайн упал", pipeline: "пайплайн идёт", review: "ждёт ревью", draft: "черновик", open: "открыт" };
const MERGE_STATUS = {
  conflict: "конфликт",
  status_checks_must_pass: "ждёт проверок",
  discussions_not_resolved: "ждёт ревьюера",
  blocked_status: "заблокирован",
  merge_request_blocked: "заблокирован",
};

const NAME_WORD = /^\p{L}[\p{L}'’-]*\.?$/u;

/** "D. Poshtakov" of "Dmitry Poshtakov", the login of a GitHub PR, and of a name that isn't a plain one. */
export function shortAuthor({ author = "", authorLogin = "", github }) {
  if (github) return author;
  const words = author.trim().split(/\s+/).filter(Boolean);
  if (words.length >= 2 && words.length <= 3 && words.every((word) => NAME_WORD.test(word))) return `${[...words[0]][0].toUpperCase()}. ${words.at(-1)}`;
  return authorLogin || author;
}

/** What the author did after the user's last action, if anything. */
const movedOn = ({ summary }) => ((summary?.theirLastAt ?? 0) > (summary?.myLastAt ?? 0) ? THEIR_MOVE[summary.theirLastKind] : undefined);

/** The state of an MR in a word or two. */
export function stateText({ kind, state, mr }) {
  if (kind === "review") return (state === "replied" && movedOn(mr)) || REVIEW_STATE[state];
  if (state === "threads") {
    const count = mr.summary?.toAnswer ?? 0;
    return count > 0 ? `${count} ${plural(count, "тред", "треда", "тредов")}` : "просят правки";
  }
  if (state === "rebase" && mr.has_conflicts) return MERGE_STATUS.conflict;
  const status = mr.detailed_merge_status;
  if (state === "other") return UNDECIDED.has(status) ? "проверяется" : (MERGE_STATUS[status] ?? clip(status ?? "неизвестно", 24));
  return (state !== "draft" && MERGE_STATUS[status]) || OWN_STATE[state];
}

// Broken or blocked, work for the user, a review to start, ready to merge. The rest is grey.
const COLOR = { failed: "red", threads: "yellow", rebase: "yellow", replied: "yellow", new: "blue", asked: "blue", ready: "green" };
export const colorOf = (item) => (stateText(item) === MERGE_STATUS.conflict ? "red" : COLOR[item.state]);

/**
 * Who has this MR: "session", "asleep" when none of its sessions can go on now, or nobody. A computer
 * without a connection counts as asleep. A coordinator that got the task stands for the session to come.
 */
function takenBy(item, state) {
  const start = startStatus(item, state);
  if (start.running || start.done) return "session";
  const ref = handedTo(item, state) ?? start.session;
  const sessions = item.sessions.length > 0 ? item.sessions : allSessions(state).filter(({ session }) => session === ref);
  // Ghostex may list a session it has just created a little later.
  if (sessions.length === 0) return ref || start.unsure ? "session" : undefined;
  return sessions.every((session) => sessionStatus(session) === "asleep" || isLost(session, state)) ? "asleep" : "session";
}

/**
 * The shape says whose MR it is, the colour what is with it, the triangle that it has a session, and a
 * pale shape that the session sleeps. Not the row's `dot`: Ghostex draws it in the icon's place, and it
 * looks the same as the live dot of a session. Nor a built-in icon for grey: Ghostex draws those almost white.
 */
function iconOf(item, state) {
  const taken = takenBy(item, state);
  return `icons/${item.kind === "review" ? "review" : "own"}-${colorOf(item) ?? "gray"}${taken ? `-${taken}` : ""}.svg`;
}

const SESSION_STATE = { working: "работает", finished: "закончила ход", idle: "простаивает", asleep: "спит" };

export function waitingText(session) {
  const approval = session.awaitingApproval === true;
  const questions = pendingQuestions(session);
  const answer = session.awaitingAnswer === true;
  const qLabel = questions > 0 ? `${questions} ${plural(questions, "вопрос", "вопроса", "вопросов")}` : "";
  if (approval && qLabel) return `одобрение и ${qLabel}`;
  if (approval && answer) return "одобрение и вопрос";
  if (approval) return "ждёт одобрения";
  if (qLabel) return qLabel;
  return "ждёт ответа";
}

export function sessionStateText(session) {
  const status = sessionStatus(session);
  return status === "asks" ? waitingText(session) : SESSION_STATE[status];
}

/** Rows under an MR. Only sessions worth a look get one; the others are told in the MR's second line. */
const MAX_SESSIONS = 6;
const ROW_STATUSES = new Set(["asks", "working", "finished"]);
// The sessions in a menu: Ghostex takes 12 items, and an MR with sessions needs three for the page and hiding.
const MENU_SESSIONS = 9;
// Ghostex takes 12 items in a menu, and the others need up to six.
const MAX_MACHINES = 6;
// How long the panel shows what came of a start: a failure also goes with the next attempt.
const FAILED_MS = 10 * 60_000;
const DONE_MS = 3 * 60_000;
// An agent needs this long to come up; only then a session without a first turn counts as not started.
const BOOT_MS = 90_000;
const RUNNING = {
  project: { badge: "создаю проект", text: "создаю проект и координатора" },
  thread: { badge: "запускаю", text: "запускаю сессию у координатора" },
  chat: { badge: "запускаю", text: "запускаю сессию" },
};
const runningOf = ({ running, machine, creates, clones }, state) =>
  running === "remote" ? { badge: "отправляю", text: `${clones ? "запускаю создание проекта" : creates ? "создаю координатора" : "отправляю задачу координатору"} ${onMachine(machine, state)}` } : RUNNING[running];

export const refOf = (mr) => mr.ref.split("/").at(-1);
const kindOf = ({ kind, mr }) => (kind === "review" ? "Ревью" : mr.github ? "Мой PR" : "Мой MR");
/** The coordinator session that got the task of this MR, while it has no session of its own. */
const handedTo = (item, state) => (item.sessions.length === 0 ? state.handed?.get(normalizeUrl(item.mr.url))?.session : undefined);
const sessionOf = (ref, state) => allSessions(state).find(({ session }) => session === ref);
/** A session that does the work itself, a thread or a chat of its own: marked only while it has no link to the MR. */
const isWorker = (ref, state) => {
  const session = sessionOf(ref, state);
  return session?.role === "thread" || (session?.role === "session" && !isHelper(session));
};
/** Where the task of an MR without a session of its own is. */
function handedText(ref, state) {
  if (isWorker(ref, state)) return "сессия без связи с MR";
  const session = sessionOf(ref, state);
  if (!isHelper(session)) return `у координатора${placeOf(ref, state)}`;
  return session.activity === "working" ? `создаётся проект${placeOf(ref, state)}` : `проект${placeOf(ref, state)} ещё не создан`;
}
const onMachine = (id, state) => `на ${clip(machineById(state, id)?.name ?? "другом компьютере", 40)}`;
/** " на build-01" for a session of another computer. */
const placeOf = (ref, state) => (machineIdOf(ref) ? ` ${onMachine(machineIdOf(ref), state)}` : "");
/** "No session" only when the links were read: until then it may be wrong. */
const noSession = (item, state) => (handedTo(item, state) ? "" : item.sessions.length === 0 && state.sessions.data && state.links ? "сессии нет" : "");

/** What to ask a new session to do about this MR. */
export function offerOf(item) {
  const since = item.mr.summary?.myLastAt;
  return startOffer(item, { stateText: stateText(item), since: since ? fullTime(since) : "" });
}

/** Whether a project or a coordinator for the repository of this MR is being created now on that computer (this one without `id`), by this MR or another. */
export const isStarting = (url, starts = new Map(), id = undefined) =>
  [...starts].some(([other, { running, creates, machine }]) => running && creates && machine === id && pageRepo(other) === pageRepo(normalizeUrl(url)));

/** How the last start for this MR goes: running, done or failed not long ago, or nothing. */
export function startStatus(item, state) {
  const start = state.starts?.get(normalizeUrl(item.mr.url));
  return start && (start.running || state.now - start.at < (start.title ? FAILED_MS : DONE_MS)) ? start : {};
}

/** Something runs or may run already: another start would make a second session. */
export const isStarted = ({ running, session, unsure }) => Boolean(running || session || unsure);

export const hasCoordinator = (projectId, { sessions }) => Boolean(coordinatorIn(projectId, sessions.data ?? []));

/**
 * The sessions that got the task of an MR and never began. The API doesn't say it, but Ghostex moves
 * `lastActiveAt` only when the agent works; until then it is the time of creation, before the mark.
 */
function unstartedOf(state) {
  const { handed, starts, now } = state;
  const found = new Map();
  if (!handed?.size) return found;
  const sessions = allSessions(state);
  for (const [url, { session: ref, at }] of handed ?? []) {
    const session = sessions.find(({ session }) => session === ref);
    // What a computer without a connection last said may be long over.
    if (!session || isLost(session, state) || session.activity === "working" || session.activity === "attention" || isWaitingSession(session)) continue;
    const start = starts?.get(url);
    if (start?.running || !(Date.parse(session.lastActiveAt) <= at)) continue;
    if (start?.title || now - at >= BOOT_MS) found.set(ref, url);
  }
  return found;
}

const isLost = ({ machine }, state) => Boolean(machine && machineById(state, machine)?.error);

const lowerFirst = (text) => `${text[0].toLowerCase()}${text.slice(1)}`;

export const coordinatorDraft = (url, offer) =>
  `MR: ${url}\n${offer.text}\nРабочую сессию свяжи с этим MR (ghostex link add), себя не связывай.`;

/**
 * The menu items that start work on this MR on this computer, `here` is the name next to the other computers:
 * by the coordinator of its project, a draft to it, a new chat there, or a new project.
 */
function localStartsOf(item, state) {
  if (!state.repos || item.sessions.length > 0 || isStarted(startStatus(item, state))) return [];
  const offer = offerOf(item);
  if (!offer) return [];
  const { url } = item.mr;
  const project = projectFor(url, state.repos);
  // Not the plain names for a handed MR: its task is already with the coordinator, this is one more session.
  const again = handedTo(item, state);
  if (project && hasCoordinator(project, state)) {
    if (state.canStart && state.canCreate) {
      return [{ title: `${again ? "Запустить ещё одну сессию" : "Запустить у координатора"}: ${offer.name}`, here: `${again ? "ещё одна сессия" : offer.name} у координатора${again ? `, ${offer.name}` : ""}`, icon: "player-play", action: { extension: "start-thread" } }];
    }
    if (state.canOpen) {
      return [{
        title: `${again ? "Написать координатору" : "Поручить координатору"}: ${offer.name}`,
        here: again ? `написать координатору про ${offer.name}` : `поручить координатору ${offer.name}`,
        icon: "message-plus",
        action: { messageCoordinator: { project, draft: coordinatorDraft(url, offer) } },
      }];
    }
  }
  if (!state.canStart) return [];
  if (project) {
    // The phone app loses this draft and opens an empty chat (seen in 15.1.0), so the item says where it works.
    const draft = { title: `Новый чат с черновиком: ${offer.name} (не с телефона)`, here: `новый чат с черновиком, ${offer.name} (не с телефона)`, icon: "message-plus", action: { newAgent: { project, draft: `Сначала выполни: ghostex link add ${url}\n${offer.text}` } } };
    if (!state.canCreate) return [draft];
    return [{ title: again ? `Отдельный чат: ${lowerFirst(offer.title)}` : offer.title, here: `${lowerFirst(offer.title)}${again ? " в отдельном чате" : ""}`, icon: "player-play", action: { extension: "start-chat" } }, draft];
  }
  if (!state.canCreate || again || isStarting(url, state.starts)) return [];
  return [{ title: `Создать проект и ${lowerFirst(offer.title)}`, here: `создать проект и ${lowerFirst(offer.title)}`, icon: "folder-plus", action: { extension: "start-project" } }];
}

/** The long draft next to a start that sends the same task itself. Without the permissions for that start the draft is the only one. */
const isSpareDraft = ({ action }, i) => i > 0 && Boolean(action.newAgent);

/** One item for each other computer that can be reached now, the chosen one first; its coordinator does the rest. */
function remoteStartsOf(item, state, chosen) {
  if (!state.canStart || !state.canCreate || item.sessions.length > 0 || isStarted(startStatus(item, state))) return [];
  const offer = offerOf(item);
  if (!offer) return [];
  const again = handedTo(item, state) ? "ещё одна сессия, " : "";
  return [...(state.machines ?? [])]
    .sort((a, b) => (b.id === chosen) - (a.id === chosen))
    .filter(({ id, error }) => !error && !isStarting(item.mr.url, state.starts, id))
    .slice(0, MAX_MACHINES)
    .map(({ id, name }) => ({ title: `На ${clip(name, 40)}: ${again}${offer.name}`, icon: "server", action: { extension: { name: "start-remote", data: id } } }));
}

/**
 * The starts of an MR. With another computer in the settings that one goes first and the start here says
 * where it is; one that can't be used says so in its place, so nothing starts here by mistake.
 */
function startsOf(item, state, withDraft = true) {
  const target = targetOf(state);
  const local = localStartsOf(item, state).filter((start, i) => withDraft || !isSpareDraft(start, i));
  const starts = remoteStartsOf(item, state, target?.machine?.id);
  if (!target) return [...local.map(({ here, ...start }) => start), ...starts];
  const first = !target.problem && starts[0]?.action.extension.data === target.machine?.id ? starts.splice(0, 1) : [];
  first.push(...local.map(({ here, ...start }) => ({ ...start, title: `На этом компьютере: ${here}` })));
  const all = [...first, ...starts];
  if (!target.problem || all.length === 0) return all;
  return [{ title: `${clip(target.problem, 80)}: проверить ещё раз`, icon: "alert-triangle", action: { extension: "check-machine" } }, ...all];
}

const pageOf = (mr) => ({ openUrl: mr.url });
/** The session a click on the MR opens: the one just started, else the first linked one. */
const focusOf = (item, state) => (state.canOpen ? (startStatus(item, state).session ?? item.sessions[0]?.session) : undefined);
const focus = (session) => (!session ? undefined : machineIdOf(session) ? { extension: { name: "open-remote", data: session } } : { focusSession: session });

export const HIDE_ACTIONS = { "hide-until-change": "change", hide: "forever", unhide: null };
const HIDE_ITEMS = [
  { title: "Скрыть до изменений", icon: "eye-off", action: { extension: "hide-until-change" } },
  { title: "Скрыть совсем", icon: "eye-off", action: { extension: "hide" } },
];
const UNHIDE_ITEM = { title: "Вернуть", icon: "eye", action: { extension: "unhide" } };
const HIDDEN_HOW = { change: "скрыт до изменений", forever: "скрыт совсем" };

/** The right-click menu of an MR: the starts of a session or, when a click opens one, the page and the sessions; then hiding. */
function mrMenu(item, state, { starts, hide }) {
  const open = !focusOf(item, state) ? [] : [
    { title: item.mr.github ? "Открыть в GitHub" : "Открыть в GitLab", icon: "external-link", action: pageOf(item.mr) },
    // The only way to a session without a row, so the item says what it is doing.
    ...item.sessions.slice(0, MENU_SESSIONS).map((session) => ({ title: `Открыть сессию: ${clip(session.title, 50)} (${isLost(session, state) ? "нет связи" : sessionStateText(session)})`, icon: "message", action: focus(session.session) })),
  ];
  const handed = state.canOpen && handedTo(item, state);
  if (handed) open.push({ title: isWorker(handed, state) || isHelper(sessionOf(handed, state)) ? "Открыть сессию" : "Открыть координатора", icon: "message", action: focus(handed) });
  const menu = [...starts, ...open, ...(item.hidden ? [UNHIDE_ITEM] : hide ? HIDE_ITEMS : [])];
  return menu.length > 0 ? menu : undefined;
}

// A row is one line that Ghostex cuts at the width of the sidebar.
const LINE = 45;
const isLong = ({ detail }) => detail.length > LINE;
const WHY_MAX = 1500;

/** A text block draws Markdown: a word with its signs, like SOME_NAME, goes as code. */
const literal = (text) =>
  text.split(/(`[^`]*`)/).map((part, i) => (i % 2 ? part : part.replace(/[^\s()`]*[*_[\]][^\s()`]*/g, "`$&`"))).join("");

/** The reasons of failed starts that don't fit into their rows, in full: only a text block wraps its lines. */
function whyBlock(id, items, state) {
  const failed = items.filter(({ mr }) => mr).map((item) => [refOf(item.mr), startStatus(item, state)]).filter(([, start]) => start.title && isLong(start));
  if (failed.length === 0) return [];
  const text = failed.map(([ref, { title, detail }]) => `**${ref}: ${literal(lowerFirst(title))}**\n\n${literal(clip(detail, WHY_MAX))}`).join("\n\n");
  return [{ id: `${id}-why`, type: "text", text: [...text].slice(0, 4000).join("") }];
}

/** An MR in two lines and, under it, why its start failed; `session` is what the two lists say differently. */
function mrRow(item, state, { id = item.id, session = noSession(item, state), withStart = true, withDraft = true, withHide = true } = {}) {
  const { mr } = item;
  const start = startStatus(item, state);
  const running = start.running && runningOf(start, state);
  const handed = handedTo(item, state);
  // Above the projects the same is said by the row of the session that never began.
  const failed = start.title && !state.unstarted.has(handed);
  // The sidebar cuts the end off, so what tells the rows apart goes first.
  const about = [
    refOf(mr),
    // The user's own MRs are all theirs: GitLab lists them by author.
    item.kind === "review" && shortAuthor(mr) && clip(shortAuthor(mr), 40),
    running?.text ?? start.done ?? (handed && handedText(handed, state)),
    item.hidden && HIDDEN_HOW[item.hidden],
    kindOf(item),
    mr.draft && item.state !== "draft" && "черновик",
    item.state === "approved" && movedOn(mr) && `потом ${movedOn(mr)}`,
    ago(item.changedAt, state.now),
    !running && !start.done && session,
  ];
  const row = drop({
    id,
    icon: iconOf(item, state),
    title: clip(mr.title),
    subtitle: clip(about.filter(Boolean).join(" · "), 190),
    badge: running?.badge ?? (start.done ? "запущено" : stateText(item)),
    action: focus(focusOf(item, state)) ?? pageOf(mr),
    menu: mrMenu(item, state, { starts: withStart ? startsOf(item, state, withDraft) : [], hide: withHide }),
  });
  return failed ? [row, drop({ id: `${id}-failed`, icon: "alert-triangle", title: clip(start.title), subtitle: clip(start.detail, 190), action: focus(state.canOpen && start.session) ?? (isLong(start) ? { openView: EXTENSION } : undefined) })] : [row];
}

/** The end of the second line when no session of the MR has a row: short, without the computer. */
function inactiveText({ sessions }, state) {
  const n = sessions.length;
  const states = sessions.map((session) => (isLost(session, state) ? "lost" : sessionStatus(session)));
  if (n === 1) return states[0] === "lost" ? "нет связи" : `сессия ${SESSION_STATE[states[0]]}`;
  const sessionsWord = plural(n, "сессия", "сессии", "сессий");
  const [common] = states;
  if (common !== "lost" && states.every((status) => status === common)) return `${n} ${sessionsWord} ${common === "asleep" ? plural(n, "спит", "спят", "спят") : plural(n, "простаивает", "простаивают", "простаивают")}`;
  return `${n} ${plural(n, "неактивная", "неактивные", "неактивных")} ${sessionsWord}`;
}

/** An MR, then a row per linked session that asks, works or has finished its turn. */
function mrRows(item, state, fits) {
  const active = item.sessions.filter((session) => ROW_STATUSES.has(sessionStatus(session)));
  const rest = item.sessions.length - active.length;
  // Without a session row the second line tells of the sessions.
  const session = item.sessions.length === 0 ? noSession(item, state) : rest === 0 ? "" : active.length === 0 ? inactiveText(item, state) : `ещё ${rest} ${plural(rest, "неактивная", "неактивные", "неактивных")}`;
  const rows = mrRow(item, state, { ...fits, session });
  // Rows of their own: Ghostex draws a session's live dot only on a session row.
  const under = active.slice(0, MAX_SESSIONS).flatMap((session) => [sessionRow(session, state, `${item.id}-`, `↳ ${session.title}`, sessionStateText(session)), ...questionRows(session, state)]);
  if (active.length > MAX_SESSIONS) under.push({ id: `${item.id}-more`, icon: "dots", title: `Ещё сессий: ${active.length - MAX_SESSIONS}` });
  return [...rows, ...under];
}

// The colours of Ghostex's own dots, which it draws only for the sessions of this computer.
const DOT = { asks: "blue", working: "yellow", finished: "green", idle: "gray", asleep: "gray" };

/** `named` is false where the row above already names the computer. `project` leads the right side and stays without a connection. */
function sessionRow(session, state, prefix, title, trailing, { named = true, project } = {}) {
  const row = { id: `${prefix}${sessionKey(session)}`, title: clip(title) };
  if (!session.machine) return drop({ ...row, session: session.session, trailing: [project, trailing].filter(Boolean).join(" · ") });
  const lost = isLost(session, state);
  const text = [project, named && clip(machineById(state, session.machine)?.name ?? session.machine, 24), lost ? named && "нет связи" : trailing].filter(Boolean).join(" · ");
  const dot = lost ? "gray" : session.awaitingApproval ? "red" : DOT[sessionStatus(session)];
  return drop({ ...row, dot, trailing: text, action: focus(state.canOpen && session.session) });
}

/** What a session asks, under its row: a click on a session of another computer only offers to open it. */
function questionRows(session, state) {
  if (pendingQuestions(session) === 0 || isLost(session, state)) return [];
  const questions = (session.machine ? machineById(state, session.machine)?.questions : state.questions)?.get(session.session) ?? [];
  const row = (id, icon, title, trailing) => drop({ id: questionRowId(sessionKey(session), id), icon, title: clip(title), trailing, action: focus(state.canOpen && session.session) });
  if (questions.length === 0) return session.machine ? [row("inbox", "inbox", "Текст вопроса: Inbox Ghostex, раздел Pings")] : [];
  return questions.map(({ id, title, others, rest, drawn }) => {
    const icon = id === "more" ? "dots" : "help";
    if (drawn) return row(id, icon, drawn.title, drawn.trailing && clip(drawn.trailing, 40));
    if (rest) return row(id, icon, `Ещё вопросов: ${rest}`);
    return row(id, icon, title, others > 0 ? `и ещё ${others}` : undefined);
  });
}

const findProject = (state, projectId) => [...(state.projects.data ?? []), ...(state.machines ?? []).flatMap(({ projects }) => projects)].find((project) => project.projectId === projectId);

const projectTitle = (state, projectId) => findProject(state, projectId)?.title ?? "Проект без названия";

const HAS_COORDINATOR_WORD = /^координатор(?![\p{L}\p{N}_])/iu;

const standaloneTitle = (session) =>
  session.role === "coordinator"
    ? (HAS_COORDINATOR_WORD.test(session.title) ? session.title : `Координатор: ${session.title}`)
    : `Сессия: ${session.title}`;

/** Sessions without an MR under their project. Ghostex draws a `map` block as two narrow columns, so these are rows. */
function idleRows(items, state) {
  const byProject = new Map();
  const rank = ({ sessions: [session] }) => (sessionStatus(session) === "finished" ? 0 : session.role === "coordinator" ? 1 : 2);
  for (const item of [...items].sort((a, b) => rank(a) - rank(b))) {
    const { projectId } = item.sessions[0];
    byProject.set(projectId, [...(byProject.get(projectId) ?? []), item.sessions[0]]);
  }
  return [...byProject].flatMap(([projectId, sessions]) => [
    drop({ id: `in-${projectId.replace(":", "-")}`, icon: "folder", title: clip(projectTitle(state, projectId), 80), trailing: machineLabel(sessions[0], state) }),
    ...sessions.map((session) => {
      const isCoord = session.role === "coordinator" && !HAS_COORDINATOR_WORD.test(session.title);
      const trailing = sessionStatus(session) === "finished" ? SESSION_STATE.finished : isCoord ? "координатор" : ago(session.lastActiveAt, state.now);
      return sessionRow(session, state, "s-", session.title, trailing, { named: false });
    }),
  ]);
}

const machineLabel = (session, state) => (session.machine ? `${clip(machineById(state, session.machine)?.name ?? session.machine, 24)}${isLost(session, state) ? " · нет связи" : ""}` : undefined);

/** "app!2" of an MR address, "app#5" of a PR. */
const refOfUrl = (url) => url.replace(/^.*\/([^/]+)\/(?:-\/merge_requests|pull)\/(\d+).*$/, (all, repo, id) => `${repo}${isPull(url) ? "#" : "!"}${id}`);
const isPull = (url) => url.startsWith("https://github.com/");

/** A session that got the task of an MR and never began: the user has to look at its chat. */
function unstartedRow({ unstarted: url, sessions: [session] }, state) {
  const ref = refOfUrl(url);
  const who = session.role === "coordinator" ? `Координатор ${pageRepo(url)?.split("/").at(-1) ?? ""}${placeOf(session.session, state)}` : "Новая сессия";
  const problem = state.starts?.get(url)?.title;
  return drop({
    id: `unstarted-${sessionKey(session)}`,
    icon: problem ? "alert-triangle" : "player-play",
    title: clip(`${who} ждёт запуска`),
    subtitle: clip(`${ref} · ${problem ? lowerFirst(problem) : "агент ещё не начал, откройте чат"}`, 190),
    action: focus(state.canOpen && session.session),
  });
}

function itemRows(group, items, state, fits) {
  if (group === "idle") return idleRows(items, state);
  return items.flatMap((item) => {
    // The coordinators that pass on a question of this work's thread.
    const relays = (item.coordinators ?? []).flatMap((session) => [sessionRow(session, state, "s-", `↳ ${standaloneTitle(session)}`, waitingText(session)), ...questionRows(session, state)]);
    if (item.kind !== "session") return [...mrRows(item, state, fits), ...relays];
    if (item.unstarted) return [unstartedRow(item, state)];
    const [session] = item.sessions;
    const waiting = group === "waiting";
    // A waiting row leaves an unknown project out. The name is short so that the title keeps its room.
    const name = waiting ? findProject(state, session.projectId)?.title : projectTitle(state, session.projectId);
    return [sessionRow(session, state, "s-", standaloneTitle(session), waiting ? waitingText(session) : undefined, { project: name && clip(name, 20) }), ...(waiting ? questionRows(session, state) : []), ...relays];
  });
}

const GROUPS = {
  you: { title: "Ваш ход", folded: false },
  unknown: { title: "Выясняю, чей ход", folded: false },
  agents: { title: "Агенты работают", folded: false },
  others: { title: "Ждём других", folded: true },
  drafts: { title: "Мои черновики", folded: true },
  idle: { title: "Простаивают", folded: true },
  old: { title: "Давно без движения", folded: true },
  hidden: { title: "Скрытые", folded: true },
};

/** "сессия спит", with the number of the other sessions: the state is of the one a click opens. */
function sessionText(item, state) {
  const [first, ...others] = item.sessions;
  if (!first) return noSession(item, state);
  const text = isLost(first, state) ? "нет связи" : sessionStateText(first);
  const prefix = first.machine ? `сессия${placeOf(first.session, state)}: ` : sessionStatus(first) === "asks" && !text.startsWith("ждёт ") ? "сессия: " : "сессия ";
  return `${prefix}${text}${others.length > 0 ? ` +${others.length}` : ""}`;
}

/** Not a `session` row: Ghostex draws those without a subtitle. */
const topRows = (item, state) => mrRow(item, state, { id: `top-${item.id}`, session: sessionText(item, state) });

/** The section above the projects. It is absent when nothing is the user's move. */
function topBlock(groups, state) {
  const { waiting, ...others } = groups;
  const { items: first, rest: left } = topMoves(groups);
  // An MR the user just started work on stays in sight, wherever it stood or went.
  const pinned = Object.values(others).flat().filter((item) => item.mr && !first.includes(item) && Object.keys(startStatus(item, state)).length > 0);
  const items = [...pinned, ...first];
  const rest = left - pinned.filter((item) => groups.you.includes(item)).length;
  // Without this row a list that can't be read would look like "nothing to do".
  const problem = problemRow("top-gitlab", "GitLab", state.gitlab, state.now);
  if (items.length === 0 && problem.length === 0) return [];
  const loading = groups.unknown.length > 0 || (!state.gitlab.data && !state.gitlab.error);
  const count = `${groups.you.length}${loading ? "+" : ""}`;
  const more = rest > 0 ? [{ id: "top-rest", icon: "dots", title: `Ещё ${rest}`, action: { openView: EXTENSION } }] : [];
  return [{ id: "top", type: "rows", title: groups.you.length > 0 || loading ? `Ваш ход (${count})` : "Ваш ход", folded: false, items: [...problem, ...items.flatMap((item) => topRows(item, state)), ...more] }];
}

/** The title counts work items, not the session rows under them. */
function groupBlock(id, items, state, fits) {
  if (items.length === 0) return [];
  const { title, folded } = GROUPS[id];
  return [...whyBlock(id, items, state), { id, type: "rows", title: `${title} (${items.length})`, folded, items: itemRows(id, items, state, fits) }];
}

/** Says once where the menu is and what it can do. */
function menuHint(blocks) {
  const actions = blocks.flatMap(({ items = [] }) => items).flatMap(({ menu = [] }) => menu.map(({ action }) => action));
  const can = [actions.some(({ newAgent, messageCoordinator, extension = "" }) => newAgent || messageCoordinator || extension.name === "start-remote" || String(extension).startsWith("start-")) && "запуск сессии", actions.some(({ extension }) => extension === "hide") && "скрыть"].filter(Boolean);
  return can.length > 0 ? `Правая кнопка на MR: ${can.join(", ")}` : undefined;
}

/** Says which groups lost a part of their menus to the size limit. */
function lostBlock(lost, groups, state) {
  const inGroups = (ids, has) => ids.filter((id) => groups[id].some((item) => item.mr && has(item))).map((id) => GROUPS[id].title).join(", ");
  const starts = inGroups(lost.start, (item) => startsOf(item, state).length > 0);
  const drafts = inGroups(lost.draft.filter((id) => !lost.start.includes(id)), (item) => localStartsOf(item, state).some(isSpareDraft));
  const hides = inGroups(lost.hide, () => true);
  const text = [drafts && `новый чат с черновиком (${drafts})`, starts && `запуск сессии (${starts})`, hides && `скрытие (${hides})`].filter(Boolean).join("; ");
  return text ? [{ id: "lost", type: "text", text: `Не поместилось в меню: ${text}.` }] : [];
}

/** `waiting` also stands above the projects, so the message that nothing waits is a block of its own. */
function waitingBlock(items, state) {
  const { sessions, now } = state;
  const problem = problemRow("sessions", "Сессии", sessions, now);
  if (items.length === 0 && problem.length === 0) {
    if (!sessions.data) return { id: "waiting-none", type: "empty", title: "Загружаю сессии", icon: "clock" };
    return {
      id: "waiting-none",
      type: "empty",
      title: "Никто не ждёт ответа",
      icon: "message-circle-check",
    };
  }
  return { id: "waiting", type: "rows", title: sessions.data ? `Ждут вашего ответа (${items.length})` : "Ждут вашего ответа", folded: false, items: [...problem, ...itemRows("waiting", items, state)] };
}

/** Why the computer in the settings can't be used, unless the row of that computer says it. */
function targetProblem(state) {
  const { problem, hint, machine } = targetOf(state) ?? {};
  return problem && !machine ? [{ id: "default-machine-problem", icon: "alert-triangle", title: clip(problem), subtitle: clip(hint, 190) }] : [];
}

/** The data of the row that brings the starts back to this computer. */
export const THIS_COMPUTER = "here";

/** Where new sessions start, to choose by a click: a settings field of Ghostex can't list the computers. */
function machineBlock(state) {
  const { machines = [], defaultMachine, canCreate, pickFailed } = state;
  if (!canCreate || (machines.length === 0 && !defaultMachine)) return [];
  const target = targetOf(state);
  const pick = (id, icon, title, chosen, error) =>
    drop({ id: `pick-${id}`, icon, title, trailing: [chosen && "выбран", error].filter(Boolean).join(" · "), action: chosen ? undefined : { extension: { name: "set-machine", data: id } } });
  return [{
    id: "machine",
    type: "rows",
    title: `Где запускать: ${target ? `${clip(target.name, 40)}${target.short ? ` (${target.short})` : ""}` : "этот компьютер"}`,
    folded: true,
    items: [
      ...(pickFailed ? [{ id: "pick-failed", icon: "alert-triangle", title: "Выбор не сохранён", subtitle: "Подробности в журнале. То же поле есть в настройках расширения" }] : []),
      pick(THIS_COMPUTER, "device-laptop", "Этот компьютер", !target),
      ...machines.map(({ id, name, error }) => pick(id, "server", clip(name, 60), target?.machine?.id === id, error)),
    ],
  }];
}

function sourceBlocks(state) {
  const { gitlab, github, machines = [], now } = state;
  const blocks = [];
  const problems = [...targetProblem(state), ...problemRow("gitlab", "GitLab", gitlab, now), ...problemRow("github", "GitHub", github, now), ...machines.flatMap((machine) => problemRow(`machine-${machine.id}`, clip(machine.name, 60), { ...machine, data: machine.okAt }, now))];
  if (problems.length > 0) blocks.push({ id: "problems", type: "rows", items: problems });
  if (!gitlab.data && !gitlab.error) blocks.push({ id: "gitlab-loading", type: "empty", title: "Загружаю MR из GitLab", icon: "clock" });
  const { done, total } = gitlab.progress ?? {};
  if (total > 0 && done < total) blocks.push({ id: "gitlab-progress", type: "progress", value: done, max: total, label: `Читаю обсуждения MR: ${done} из ${total}` });
  return blocks;
}

function otherPullsBlock(pulls, now) {
  if (pulls.length === 0) return [];
  const items = pulls.map((pull) => drop({
    id: pull.id,
    icon: "brand-github",
    title: clip(pull.title),
    subtitle: clip([pull.ref, pull.author, ago(pull.updatedAt, now)].filter(Boolean).join(" · "), 190),
    badge: pull.draft ? "Draft" : undefined,
    action: { openUrl: pull.url },
  }));
  return [{ id: "github", type: "rows", title: `Чужие PR на GitHub (${items.length})`, folded: true, items }];
}

const bytes = (document) => Buffer.byteLength(JSON.stringify(document));

/** Shortens the longest lists until the document fits, and says how many rows are missing. */
export function fit(document, max = MAX_BYTES) {
  for (const cap of [MAX_ITEMS, 100, 60, 40, 25, 15, 8, 4]) {
    const blocks = document.blocks.map((block) => {
      if (block.type !== "rows" || block.items.length <= cap) return block;
      const hidden = block.items.length - cap + 1;
      return { ...block, items: [...block.items.slice(0, cap - 1), { id: `${block.id}-more`, icon: "dots", title: `Не поместилось строк: ${hidden}` }] };
    });
    const next = { ...document, blocks };
    if (bytes(next) <= max) return next;
  }
  return { ...document, blocks: document.blocks.map((block) => (block.type === "rows" ? { ...block, items: block.items.slice(0, 2) } : block)) };
}

function permissionBlock({ missing = [] }) {
  if (missing.length === 0) return [];
  return [{ id: "permissions", type: "text", text: `Не выданы разрешения: ${missing.join(", ")}. Включить: Settings > Extensions > Моя работа.` }];
}

// The first messages of new sessions may be half of the document, so the least urgent groups lose them
// when it doesn't fit: first those next to a short item that sends the same task itself. The two short
// items that hide an MR go before any start.
const LOSE = [[], ["old"], ["old", "drafts"], ["old", "drafts", "others"]];
const ALL = ["old", "drafts", "others", "you"];
const LEVELS = [
  ...LOSE.map((draft) => ({ draft, start: [], hide: [] })),
  ...[
    ...LOSE.flatMap((start) => LOSE.map((hide) => ({ start, hide }))),
    { start: ALL, hide: ["old", "drafts", "others"] },
    { start: ALL, hide: ALL },
  ].map((lost) => ({ ...lost, draft: ALL })),
];

/** Badge on the sidebar mode button: waiting sessions + non-hidden MRs/PRs where it is the user's turn. */
export function panelBadge(groups, state) {
  const waiting = groups.waiting.length;
  const total = waiting + groups.you.length;
  if (total > 0) return { count: total, tone: waiting > 0 ? "urgent" : "attention" };
  if (state.sessions?.error || state.gitlab?.error || state.github?.error) return { tone: "urgent" };
  return null;
}

// The sidebar's mode draws every block of its document, the sections included. Under a tab of its
// own the short list does not repeat the first rows of the full one.
const TABS = [{ id: "all", title: "Вся работа" }, { id: "short", title: "Кратко" }];

/** The groups of the list for this state. */
export const workOf = (state) =>
  buildWork({
    reviews: state.gitlab.data?.reviews,
    own: state.gitlab.data?.own,
    pulls: state.github.data?.pulls,
    sessions: allSessions(state),
    links: allLinks(state),
    hidden: state.hidden,
    unstarted: unstartedOf(state),
    now: state.now,
  });

/** The documents of the two surfaces: the side panel has no Projects list and needs no short list. */
export function renderPanels(current) {
  const work = workOf(current);
  const state = { ...current, unstarted: unstartedOf(current) };
  const badge = panelBadge(work.groups, state);
  const top = topBlock(work.groups, state).map((block) => ({ ...block, tab: "short" }));
  // Keep projectsTop empty when nothing waits, while the "Кратко" tab still shows a state.
  const short = top.length > 0 ? top : [{
    id: "short-empty",
    type: "empty",
    tab: "short",
    title: state.gitlab.data ? "Срочных дел нет" : "Загружаю MR из GitLab",
    icon: state.gitlab.data ? "check" : "clock",
  }];
  const toSidebar = (list) => ({
    ...list,
    badge,
    tabs: TABS,
    blocks: [...list.blocks.map((block) => (block.id === "waiting" ? block : { ...block, tab: "all" })), ...short],
  });
  // What the sidebar adds to the list, with room for the tab of each block.
  const extra = bytes(toSidebar({ blocks: [] })) + 1024;
  const sidePanel = renderWork(work, state, Math.max(8 * 1024, MAX_BYTES - extra));
  const sidebar = toSidebar(sidePanel);
  return { sidePanel, sidebar: bytes(sidebar) <= MAX_BYTES ? sidebar : fit(sidebar, MAX_BYTES) };
}

function renderWork({ groups, otherPulls }, state, max) {
  const draw = (lost) => {
    const list = Object.keys(GROUPS).flatMap((id) => groupBlock(id, groups[id], state, { withStart: !lost.start.includes(id) && id !== "hidden", withDraft: !lost.draft.includes(id), withHide: !lost.hide.includes(id) }));
    const ready = state.gitlab.data && state.sessions.data;
    return {
      schema: 1,
      title: "Моя работа",
      blocks: [
        waitingBlock(groups.waiting, state),
        ...permissionBlock(state),
        ...sourceBlocks(state),
        ...(ready && list.length === 0 && groups.waiting.length === 0 ? [{ id: "work-empty", type: "empty", title: "Работы нет", icon: "check" }] : list),
        ...otherPullsBlock(otherPulls, state.now),
        ...lostBlock(lost, groups, state),
        ...machineBlock(state),
        drop({ id: "actions", type: "buttons", title: menuHint(list), items: [{ title: "Обновить", icon: "refresh", action: { extension: "refresh" } }] }),
      ],
    };
  };
  let document;
  for (const lost of LEVELS) {
    document = draw(lost);
    if (bytes(document) <= max) break;
  }
  return fit(document, max);
}
