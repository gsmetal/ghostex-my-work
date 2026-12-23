import assert from "node:assert/strict";
import { test } from "node:test";
import { ago, colorOf, sessionStateText, stateText, waitingText } from "../src/panel.mjs";
import { pageRepo, projectFor, remoteRepo } from "../src/repos.mjs";
import { STALE_DAYS, TOP_ROWS, buildWork, isWaitingSession, pendingQuestions, sessionStatus, startOffer, topMoves } from "../src/work.mjs";

const NOW = Date.parse("2026-06-01T12:00:00Z");
const DAY = 86_400_000;
const before = (ms) => new Date(NOW - ms).toISOString();
const url = (id) => `https://gitlab.example/team/app/-/merge_requests/${id}`;
const mr = (id, extra = {}) => ({ id, url: url(id), ref: `team/app!${id}`, title: `Пример ${id}`, updatedAt: before(DAY), draft: false, detailed_merge_status: "not_approved", ...extra });
const seen = (mine, theirs = 0, extra = {}) => ({ approvedByMe: false, myLastAt: mine, theirLastAt: theirs, theirLastKind: theirs ? "push" : null, ...extra });
const session = (id, extra = {}) => ({ session: `P:${id}`, projectId: "P", sessionId: id, title: id, activity: "idle", lifecycleState: "running", awaitingAnswer: false, awaitingApproval: false, pendingQuestionCount: 0, lastActiveAt: before(0), work: null, ...extra });
const work = (input) => {
  const { groups, otherPulls } = buildWork({ now: NOW, ...input });
  return { groups, otherPulls, ids: Object.fromEntries(Object.entries(groups).filter(([, items]) => items.length).map(([name, items]) => [name, items.map((item) => item.id)])) };
};
const linked = (entries) => new Map(Object.entries(entries).map(([ref, ids]) => [`P:${ref}`, ids.map(url)]));

test("работа: состояние MR решает, чей ход", () => {
  const { ids } = work({
    reviews: [mr(1, { summary: seen(0) }), mr(2, { summary: seen(NOW - 2 * DAY, NOW - DAY) }), mr(3, { summary: seen(NOW - DAY) }), mr(4, { summary: seen(NOW, 0, { approvedByMe: true }) }), mr(5)],
    own: [
      mr(11, { summary: { open: 1, toAnswer: 1 } }), mr(12, { detailed_merge_status: "need_rebase" }), mr(13, { detailed_merge_status: "mergeable" }),
      mr(14, { detailed_merge_status: "ci_must_pass" }), mr(15, { detailed_merge_status: "ci_still_running" }), mr(16), mr(17, { draft: true, detailed_merge_status: "draft_status" }),
    ],
  });
  assert.deepEqual(ids, {
    you: ["mr-11", "mr-12", "mr-13", "mr-14", "mr-1", "mr-2"],
    unknown: ["mr-5"],
    others: ["mr-15", "mr-16", "mr-3", "mr-4"],
    drafts: ["mr-17"],
  });
});

test("работа: вопрос важнее работающей сессии, работающая сессия важнее состояния MR", () => {
  const { ids, groups } = work({
    own: [mr(1, { draft: true }), mr(2, { updatedAt: before(400 * DAY) }), mr(3, { detailed_merge_status: "mergeable" })],
    sessions: [session("Gask", { awaitingAnswer: true, activity: "working" }), session("Gwork", { activity: "working" }), session("Gidle"), session("Gdraft", { activity: "working" })],
    links: linked({ Gask: [3], Gwork: [3, 2], Gidle: [3], Gdraft: [1] }),
  });
  assert.deepEqual(ids, { waiting: ["mr-3"], agents: ["mr-1", "mr-2"] });
  assert.deepEqual(groups.waiting[0].sessions.map(({ sessionId }) => sessionId), ["Gask", "Gwork", "Gidle"]);
  assert.equal(stateText(groups.waiting[0]), "к мержу");
});

test("работа: сессии без MR делятся на ждущие, работающие и простаивающие, спящие не показываются", () => {
  const { ids } = work({
    sessions: [
      session("Gforyou", { work: { forYou: 2 } }), session("Gwork", { activity: "working" }), session("Gdone", { activity: "attention" }),
      session("Gidle"), session("Gold", { lifecycleState: "sleeping" }),
    ],
  });
  assert.deepEqual(ids, { waiting: ["s-Gforyou"], agents: ["s-Gwork"], idle: ["s-Gdone", "s-Gidle"] });
  assert.equal(sessionStatus(session("G", { lifecycleState: "sleeping", activity: "working" })), "asleep");
});

test("работа: в каждой группе сначала свежие, без учёта вида и состояния", () => {
  const { ids } = work({
    reviews: [
      mr(1, { updatedAt: before(DAY), summary: seen(0) }), mr(2, { updatedAt: before(36 * DAY), summary: seen(0) }),
      // The age in the row is of the author's answer, and so is the place.
      mr(3, { updatedAt: before(0), summary: seen(NOW - 12 * DAY, NOW - 9 * DAY) }),
      mr(4, { updatedAt: before(3 * DAY), summary: seen(NOW - 3 * DAY) }), mr(5, { updatedAt: before(200 * DAY), summary: seen(0) }),
    ],
    own: [
      mr(11, { updatedAt: before(5 * DAY), summary: { open: 1, toAnswer: 1 } }), mr(12, { updatedAt: before(3 * DAY), detailed_merge_status: "mergeable" }),
      mr(13, { updatedAt: before(2 * DAY), detailed_merge_status: "need_rebase" }), mr(14, { updatedAt: before(4 * DAY) }), mr(15, { updatedAt: before(2 * DAY) }), mr(16, { updatedAt: before(100 * DAY) }),
    ],
    // A session that is alive does not make its MR newer.
    sessions: [session("Gidle")], links: linked({ Gidle: [2] }),
  });
  assert.deepEqual(ids, { you: ["mr-1", "mr-13", "mr-12", "mr-11", "mr-3", "mr-2"], others: ["mr-15", "mr-4", "mr-14"], old: ["mr-16", "mr-5"] });
});

test("работа: сессии без MR стоят над MR, а не под чужим MR", () => {
  const { ids } = work({ own: [mr(1, { updatedAt: before(0) })], sessions: [session("Gmr", { activity: "working" }), session("Galone", { activity: "working", lastActiveAt: before(DAY) })], links: linked({ Gmr: [1] }) });
  assert.deepEqual(ids, { agents: ["s-Galone", "mr-1"] });
});

test("работа: скрытый MR уходит из всех групп, но вопрос его сессии виден", () => {
  const hidden = new Map([[url(1), { mode: "change" }], [url(2), { mode: "forever" }], [url(3), { mode: "forever" }], [url(4), { mode: "change" }]]);
  const { ids, groups } = work({
    own: [mr(1, { detailed_merge_status: "mergeable" }), mr(2), mr(3), mr(4, { updatedAt: before(200 * DAY) }), mr(5)],
    sessions: [session("Gwork", { activity: "working" }), session("Gask", { awaitingAnswer: true })],
    links: linked({ Gwork: [2], Gask: [3] }), hidden,
  });
  assert.deepEqual(ids, { waiting: ["mr-3"], others: ["mr-5"], hidden: ["mr-1", "mr-2", "mr-4"] });
  assert.deepEqual(groups.hidden.map((item) => item.hidden), ["change", "forever", "change"]);
});

test("короткий список: вместе с вопросами агентов не больше пяти, остальное числом", () => {
  const list = (n) => Array.from({ length: n }, (_, i) => i);
  const shown = (waiting, you) => {
    const { items, rest } = topMoves({ waiting: list(waiting), you: list(you) });
    return [items.length, rest];
  };
  assert.equal(TOP_ROWS, 5);
  assert.deepEqual([shown(0, 0), shown(0, 5), shown(0, 6), shown(2, 13), shown(9, 3)], [[0, 0], [5, 0], [5, 1], [3, 10], [1, 2]]);
});

test("работа: координаторы без вопросов уходят в простаивающие, а с вопросами или одобрением — в ждущие", () => {
  const boss = (id, extra) => session(id, { role: "coordinator", ...extra });
  const { ids, groups } = work({
    own: [mr(1)],
    sessions: [
      boss("Gstill"),
      boss("Gdone", { activity: "attention" }),
      boss("Gwork", { activity: "working" }),
      boss("Gask", { awaitingAnswer: true }),
      boss("Gq", { pendingQuestionCount: 2, lifecycleState: "sleeping" }),
      boss("Gappr", { awaitingApproval: true }),
      boss("Gmr"),
      boss("Gold", { lifecycleState: "sleeping" }),
      session("Gthread", { role: "thread" }),
    ],
    links: linked({ Gmr: [1] }),
  });
  assert.equal("coordinators" in groups, false);
  assert.deepEqual(ids, { waiting: ["s-Gask", "s-Gq", "s-Gappr"], agents: ["s-Gwork"], others: ["mr-1"], idle: ["s-Gstill", "s-Gdone", "s-Gmr", "s-Gthread"] });
  assert.equal(groups.others[0].sessions.length, 0);
});

test("работа: координатор с вопросом и ссылками на несколько MR остаётся одной отдельной строкой", () => {
  const shop = session("Gshop", { role: "coordinator", pendingQuestionCount: 1, title: "Shop" });
  const rev1 = session("Grev1", { role: "thread", title: "Ревью shop MR 1" });
  const rev2 = session("Grev2", { role: "thread", lifecycleState: "sleeping", title: "Ревью shop MR 2" });
  const approved = mr(1, { summary: seen(NOW - 3_600_000, 0, { approvedByMe: true }) });
  const authorMove = mr(2, { summary: seen(NOW - 3_600_000) });
  const first = work({
    reviews: [approved, authorMove],
    sessions: [shop, rev1, rev2],
    links: linked({ Gshop: [1, 2], Grev1: [1], Grev2: [2] }),
  });
  assert.deepEqual(first.ids, { waiting: ["s-Gshop"], others: ["mr-1", "mr-2"] });
  assert.deepEqual(first.groups.others.map((item) => [item.id, item.sessions.map((s) => s.sessionId)]), [
    ["mr-1", ["Grev1"]],
    ["mr-2", ["Grev2"]],
  ]);

  // Worker thread with a question or approval still lifts its own MR into waiting.
  for (const extra of [{ pendingQuestionCount: 1 }, { awaitingApproval: true }]) {
    const lifted = work({
      reviews: [approved, authorMove],
      sessions: [shop, { ...rev1, ...extra }, rev2],
      links: linked({ Gshop: [1, 2], Grev1: [1], Grev2: [2] }),
    });
    assert.deepEqual(lifted.ids, { waiting: ["s-Gshop", "mr-1"], others: ["mr-2"] });
    assert.deepEqual(lifted.groups.waiting[1].sessions.map((s) => s.sessionId), ["Grev1"]);
  }
});

test("работа: вопрос треда, повторённый у координатора, это одна работа, а свои вопросы координатора отдельная", () => {
  const boss = session("Gboss", { role: "coordinator", pendingQuestionCount: 1 });
  const asks = session("Gasks", { role: "thread", coordinator: "P:Gboss", awaitingAnswer: true, activity: "working" });
  const run = (sessions, links = { Gasks: [1] }) => work({ reviews: [mr(1, { summary: seen(0) })], sessions, links: linked(links) });
  const shape = ({ groups }) => groups.waiting.map((item) => [item.id, (item.coordinators ?? []).map(({ sessionId }) => sessionId)]);

  assert.deepEqual(shape(run([boss, asks])), [["mr-1", ["Gboss"]]]);
  // A thread without an MR keeps its coordinator too.
  assert.deepEqual(shape(run([boss, asks], {})), [["s-Gasks", ["Gboss"]]]);
  // Before the minute is over only the thread asks; after the answer nobody does.
  assert.deepEqual(shape(run([{ ...boss, pendingQuestionCount: 0 }, asks])), [["mr-1", []]]);
  assert.deepEqual(shape(run([{ ...boss, pendingQuestionCount: 0 }, { ...asks, awaitingAnswer: false }])), []);

  // More questions than asking threads, an approval or a card of its own: the coordinator waits by itself.
  for (const extra of [{ pendingQuestionCount: 2 }, { awaitingApproval: true }, { awaitingAnswer: true }]) {
    assert.deepEqual(shape(run([{ ...boss, ...extra }, asks])), [["s-Gboss", []], ["mr-1", []]]);
  }
  // Another coordinator's thread, or a thread that doesn't ask, explains nothing.
  for (const extra of [{ coordinator: "P:Gother" }, { awaitingAnswer: false }]) {
    assert.ok(shape(run([boss, { ...asks, ...extra }])).some(([id]) => id === "s-Gboss"));
  }
});

test("работа: pendingQuestionCount и awaitingApproval переводят даже спящую сессию в ждущие", () => {
  const q = session("Gq", { pendingQuestionCount: 3, lifecycleState: "sleeping" });
  const appr = session("Ga", { awaitingApproval: true, lifecycleState: "sleeping" });
  const both = session("Gb", { awaitingApproval: true, pendingQuestionCount: 2 });
  const apprAns = session("Gc", { awaitingApproval: true, awaitingAnswer: true });
  const ans = session("Gd", { awaitingAnswer: true });
  const legacy = session("Ge", { work: { forYou: 2 }, pendingQuestionCount: 1 });
  assert.deepEqual([isWaitingSession(q), isWaitingSession(appr), isWaitingSession(session("Gn"))], [true, true, false]);
  assert.deepEqual([pendingQuestions(q), pendingQuestions(legacy), pendingQuestions(session("Gn"))], [3, 2, 0]);
  assert.deepEqual([sessionStatus(q), sessionStatus(appr)], ["asks", "asks"]);
  assert.deepEqual(
    [waitingText(q), waitingText(appr), waitingText(both), waitingText(apprAns), waitingText(ans), waitingText(legacy)],
    ["3 вопроса", "ждёт одобрения", "одобрение и 2 вопроса", "одобрение и вопрос", "ждёт ответа", "2 вопроса"],
  );
  assert.equal(sessionStateText(session("Gw", { activity: "working" })), "работает");
  assert.equal(sessionStateText(appr), "ждёт одобрения");
});

test("работа: спящая сессия остаётся при своём MR", () => {
  const { groups } = work({ own: [mr(1)], sessions: [session("Gold", { lifecycleState: "sleeping" })], links: linked({ Gold: [1] }) });
  assert.equal(groups.others[0].sessions.length, 1);
});

test("работа: каждый MR и каждая сессия стоят в списке один раз", () => {
  const both = mr(1, { summary: seen(0) });
  const { groups } = work({
    reviews: [both, mr(2, { summary: seen(0) })],
    own: [{ ...both, summary: { open: 0, toAnswer: 0 } }, mr(3)],
    sessions: [session("Ga"), session("Gb")],
    links: new Map([["P:Ga", [`${url(2)}/`, `${url(2)}#note_5`]], ["P:Gb", [url(99)]]]),
  });
  const items = Object.values(groups).flat();
  assert.deepEqual(items.map(({ id }) => id).sort(), ["mr-1", "mr-2", "mr-3", "s-Gb"]);
  assert.equal(items.find(({ id }) => id === "mr-1").kind, "own");
  assert.equal(items.find(({ id }) => id === "mr-2").sessions.length, 1);
});

test("работа: ровно 90 дней без движения ещё на месте, больше уходит в «Давно без движения»", () => {
  const limit = STALE_DAYS * DAY;
  assert.equal(STALE_DAYS, 90);
  const { ids } = work({
    reviews: [mr(1, { updatedAt: before(limit), summary: seen(0) }), mr(2, { updatedAt: before(limit + 1), summary: seen(0) })],
    own: [mr(3, { updatedAt: before(limit) }), mr(4, { updatedAt: before(limit + 1) }), mr(5, { updatedAt: before(limit + 1), draft: true })],
  });
  assert.deepEqual(ids, { you: ["mr-1"], others: ["mr-3"], old: ["mr-4", "mr-5", "mr-2"] });
});

test("работа: движением считаются и обсуждение, и связанная сессия", () => {
  const { ids } = work({
    reviews: [mr(1, { updatedAt: before(100 * DAY), summary: seen(NOW - 100 * DAY, NOW - 89 * DAY) })],
    own: [mr(2, { updatedAt: before(100 * DAY) }), mr(3, { updatedAt: before(100 * DAY) })],
    sessions: [session("Gnew"), session("Glong", { lastActiveAt: before(95 * DAY) })],
    links: linked({ Gnew: [2], Glong: [3] }),
  });
  assert.deepEqual(ids, { you: ["mr-1"], others: ["mr-2"], old: ["mr-3"] });
});

test("работа: PR GitHub встают в те же группы, чужие без запроса ревью отдельно", () => {
  const pull = (id, extra) => ({ id, url: `https://github.com/acme/lib/pull/${id}`, ref: `lib#${id}`, title: "PR", updatedAt: before(DAY), mine: false, wantsMe: false, draft: false, ...extra });
  const { ids, otherPulls } = work({ pulls: [pull(1, { wantsMe: true }), pull(2, { mine: true }), pull(3, { mine: true, draft: true }), pull(4)] });
  assert.deepEqual(ids, { you: ["pr-1"], others: ["pr-2"], drafts: ["pr-3"] });
  assert.deepEqual(otherPulls.map(({ id }) => id), ["pr-4"]);
});

test("состояние MR одним-двумя словами и его цвет", () => {
  const look = (kind, state, extra) => [stateText({ kind, state, mr: mr(1, extra) }), colorOf({ kind, state, mr: mr(1, extra) })];
  const own = (state, status, extra) => look("own", state, { detailed_merge_status: status, ...extra });
  assert.deepEqual(own("failed", "ci_must_pass"), ["пайплайн упал", "red"]);
  assert.deepEqual(own("rebase", "conflict"), ["конфликт", "red"]);
  assert.deepEqual(own("rebase", "need_rebase", { has_conflicts: true }), ["конфликт", "red"]);
  assert.deepEqual(own("rebase", "need_rebase"), ["ребейз", "yellow"]);
  assert.deepEqual(own("threads", "not_approved", { summary: { toAnswer: 3 } }), ["3 треда", "yellow"]);
  assert.deepEqual(own("threads", "requested_changes"), ["просят правки", "yellow"]);
  assert.deepEqual(own("ready", "mergeable"), ["к мержу", "green"]);
  assert.deepEqual(own("pipeline", "ci_still_running"), ["пайплайн идёт", undefined]);
  assert.deepEqual(own("review", "not_approved"), ["ждёт ревью", undefined]);
  assert.deepEqual(own("review", "discussions_not_resolved"), ["ждёт ревьюера", undefined]);
  assert.deepEqual(own("other", "unchecked"), ["проверяется", undefined]);
  assert.deepEqual(own("draft", "conflict"), ["черновик", undefined]);
  assert.deepEqual(look("review", "new"), ["новое", "blue"]);
  assert.deepEqual(look("review", "asked"), ["просят ревью", "blue"]);
  assert.deepEqual(look("review", "replied", { summary: seen(1, 2) }), ["новый пуш", "yellow"]);
  assert.deepEqual(look("review", "approved", { summary: seen(1, 2, { approvedByMe: true }) }), ["одобрено", undefined]);
  assert.deepEqual(look("review", "author", { summary: seen(2) }), ["ход автора", undefined]);
  assert.deepEqual(look("review", "unknown"), ["выясняю", undefined]);
});

test("возраст считается и от даты, и от миллисекунд", () => {
  assert.equal(ago(before(2 * DAY), NOW), "2 дн");
  assert.equal(ago(NOW - 2 * DAY, NOW), "2 дн");
  assert.equal(ago(undefined, NOW), "");
});

test("возраст меньше часа считается в минутах", () => {
  const MINUTE = 60_000;
  const cases = [
    [-2 * MINUTE, "только что"],
    [0, "только что"],
    [MINUTE - 1, "только что"],
    [MINUTE, "1 мин"],
    [60 * MINUTE - 1, "59 мин"],
    [60 * MINUTE, "1 ч"],
    [DAY - 1, "23 ч"],
    [DAY, "1 дн"],
  ];
  for (const [age, text] of cases) assert.equal(ago(before(age), NOW), text, `${age} мс`);
});

test("задача новой сессии: что сделать, состояние, ничего не публиковать и не мержить", () => {
  const offer = (kind, state, since = "") => startOffer({ kind, state }, { stateText: "слово", since });
  for (const [kind, state, title, difficulty] of [["review", "new", "Запустить ревью", "focused"], ["own", "threads", "Разобрать треды", "focused"], ["own", "rebase", "Сделать ребейз", "simple"], ["own", "failed", "Разобрать пайплайн", "focused"], ["own", "draft", "Продолжить", "focused"]]) {
    const { text, title: shown, work } = offer(kind, state);
    assert.deepEqual([shown, work], [title, difficulty]);
    assert.match(text, /состояние: слово\./);
    for (const limit of [/ничего не публикуй/, /не мержи/i, /не аппрувь/]) assert.match(text, limit);
  }
  assert.match(offer("review", "new").text, /описание и все треды/);
  const again = offer("review", "replied", "10.05.26, 10:00");
  assert.equal(again.title, "Запустить повторное ревью");
  assert.match(again.text, /изменилось после моего последнего действия \(10\.05\.26, 10:00\)/);
  assert.equal(offer("review", "unknown"), null);
});

test("репозиторий узнаётся по git remote и по адресу MR", () => {
  for (const remote of ["git@gitlab.example:group/sub/app.git", "https://user:pass@gitlab.example/group/sub/app", "ssh://git@gitlab.example:2222/group/sub/app.git", "https://GitLab.example:8443/group/sub/app/"]) assert.equal(remoteRepo(remote), "gitlab.example/group/sub/app");
  assert.equal(remoteRepo("ssh://git@ssh.github.com:443/acme/lib.git"), "github.com/acme/lib");
  for (const remote of ["", "/srv/git/app.git", "https://github.com.evil.example"]) assert.equal(remoteRepo(remote), null);
  assert.equal(remoteRepo("https://github.com.evil.example/acme/lib"), "github.com.evil.example/acme/lib");
  assert.equal(pageRepo("https://gitlab.example/group/sub/app/-/merge_requests/5"), "gitlab.example/group/sub/app");
  assert.equal(pageRepo("https://github.com/acme/lib/pull/5"), "github.com/acme/lib");
});

test("новая сессия открывается в основном проекте, а не в его worktree", () => {
  const repos = [{ projectId: "Ptree", repo: "gitlab.example/Team/App", kind: "worktree" }, { projectId: "Pmain", repo: "gitlab.example/team/app", kind: "main" }, { projectId: "Pother", repo: "gitlab.example/team/app-two", kind: "main" }];
  assert.equal(projectFor(url(1), repos), "Pmain");
  assert.equal(projectFor(url(1), repos.slice(0, 1)), "Ptree");
  assert.equal(projectFor(url(1), repos.slice(2)), null);
});
