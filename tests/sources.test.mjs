import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { createApp, readPreferences } from "../src/app.mjs";
import { createGhostex, readSessionLinks } from "../src/ghostex.mjs";
import { createGithub } from "../src/github.mjs";
import { createGitlab } from "../src/gitlab.mjs";
import { createHanded } from "../src/handed.mjs";
import { createHidden } from "../src/hidden.mjs";
import { coordinatorDraft, panelBadge, renderPanels, shortAuthor } from "../src/panel.mjs";
import { createRepos } from "../src/repos.mjs";
import { retryNetwork, shortReason } from "../src/run.mjs";
import { checkPanel } from "./check-panel.mjs";
import { SESSIONS, startMock } from "./mock-ghostex.mjs";

const ALL = new Set(["sessions.open", "agents.start"]);
const HOUR = 3_600_000;
const START = Date.parse("2026-01-10T12:00:00Z");
// Never the data folder of an installed extension.
const dataRoot = await mkdtemp(join(tmpdir(), "my-work-test-"));
after(() => rm(dataRoot, { recursive: true }));

const quiet = Object.assign(() => {}, { change: () => {} });

const mr = (id, extra = {}) => ({
  id, iid: id, project_id: 7, title: `Пример ${id}`, web_url: `https://gitlab.example/team/app/-/merge_requests/${id}`,
  references: { full: `team/app!${id}` }, author: { id: 2, name: "Иван Примеров", username: "iprimerov" }, draft: false, sha: `sha${id}`, user_notes_count: 0,
  detailed_merge_status: "mergeable", updated_at: "2026-01-10T08:00:00Z", ...extra,
});

/** A GitLab with made-up MRs; `broken` makes every call fail with that message. */
function fakeGitlab({ reviews = [], own = [] }) {
  const fake = { reviews, own, discussions: {}, calls: [], broken: null };
  fake.api = async (path) => {
    fake.calls.push(path);
    if (fake.broken) throw Object.assign(new Error(fake.broken), { command: "glab" });
    if (path === "user") return { id: 1, username: "me" };
    const page = Number(/[?&]page=(\d+)/.exec(path)?.[1] ?? 1);
    const slice = (list) => list.slice((page - 1) * 100, page * 100);
    if (path.includes("reviewer_username=me")) return slice(fake.reviews);
    if (path.includes("author_username=me")) return slice(fake.own);
    if (path.endsWith("/approvals")) return { approved_by: [] };
    if (path.includes("/discussions")) return fake.discussions[/merge_requests\/(\d+)/.exec(path)[1]] ?? [];
    const id = Number(path.split("/").at(-1));
    return { ...fake.own.find((item) => item.id === id), detailed_merge_status: "need_rebase" };
  };
  fake.detailCalls = () => fake.calls.filter((path) => path.includes("/discussions")).length;
  return fake;
}

async function setup({ gitlab = fakeGitlab({ reviews: [mr(1)], own: [mr(2)] }), githubApi, origins = { demo: "git@github.com:acme/lib.git" }, readLinks = async () => ({ links: { items: [] } }), mock = {}, questions = new Map(), dir } = {}) {
  const clock = { now: START };
  dir ??= await mkdtemp(join(dataRoot, "app-"));
  const ghostexMock = await startMock(mock);
  const ghostex = createGhostex({ url: ghostexMock.url, token: "mock-token" });
  const app = createApp({
    ghostex,
    hidden: createHidden({ dir, now: () => clock.now }),
    handed: createHanded({ dir }),
    makeGitlab: (host, onProgress) => createGitlab({ api: gitlab.api, now: () => clock.now, onProgress }),
    github: createGithub({
      api: githubApi ?? (async (path) => (path === "user" ? { login: "me" } : [{ id: 9, number: 5, title: "Пример PR", html_url: "https://github.com/acme/lib/pull/5", user: { login: "other" }, requested_reviewers: [{ login: "me" }], updated_at: "2026-01-10T08:00:00Z" }])),
    }),
    log: quiet,
    readLinks,
    questionsOf: async () => questions,
    readMachines: async () => ({ machines: [], network: null }),
    readRepos: createRepos({ originOf: async (path) => origins[path.split("/").at(-1)] ?? "", kindOf: async () => "main" }),
    now: () => clock.now,
  });
  return { app, ghostex, gitlab, mock: ghostexMock, clock, last: () => ghostexMock.panels.at(-1), block: (id) => ghostexMock.panels.at(-1).blocks.find((item) => item.id === id) };
}

// Without a coordinator in the project a start is a chat with a draft.
const alone = { sessions: SESSIONS.filter(({ role }) => role !== "coordinator") };
const HIDE = ["Скрыть до изменений", "Скрыть совсем"];
const rowsOf = (block, id) => block.items.filter((item) => item.id.includes(id));

test("панель собирается из всех источников и принимается на обеих поверхностях", async () => {
  const links = { "Pdemo:Gwork": [{ kind: "pullRequest", url: `${mr(2).web_url}/` }] };
  const { app, gitlab, mock, block } = await setup({ readLinks: async (ref) => ({ links: { items: links[ref] ?? [] } }) });
  await app.refreshAll();
  assert.deepEqual(mock.refused, []);
  assert.deepEqual(block("waiting").items.map((item) => [item.session, item.trailing]), [["Pdemo:Gask", "Демо · ждёт ответа"]]);
  assert.equal(block("you").title, "Ваш ход (2)");
  assert.match(rowsOf(block("you"), "mr-1")[0].subtitle, /^app!1 · И. Примеров · Ревью · 4 ч · сессии нет$/);
  const agents = block("agents");
  assert.equal(agents.title, "Агенты работают (1)");
  assert.match(agents.items[0].subtitle, /^app!2 · Мой MR · 4 ч$/);
  assert.deepEqual(agents.items[0].action, { focusSession: "Pdemo:Gwork" });
  assert.deepEqual(agents.items[0].menu[0].action, { openUrl: mr(2).web_url });
  assert.deepEqual([agents.items[1].session, agents.items[1].trailing], ["Pdemo:Gwork", "работает"]);
  assert.equal(agents.items.length, 2);
  assert.deepEqual([block("idle").title, block("idle").folded], ["Простаивают (2)", true]);
  assert.deepEqual(block("idle").items.map((item) => [item.title, item.trailing]), [["Демо", undefined], ["Координатор импорта", "закончила ход"], ["Разбор логов", "1 дн"]]);
  assert.equal(block("coordinators"), undefined);
  // One poll feeds both: the sidebar carries the badge and the short list tab; sidePanel omits badge.
  const { tabs, blocks, badge, ...sidebar } = mock.panels.at(-1);
  assert.deepEqual(badge, { count: 3, tone: "urgent" });
  assert.equal("badge" in mock.sidePanels.at(-1), false);
  assert.deepEqual({ ...sidebar, blocks: blocks.filter(({ id }) => id !== "top").map(({ tab, ...rest }) => rest) }, mock.sidePanels.at(-1));
  assert.deepEqual(tabs.map(({ id }) => id), ["all", "short"]);
  assert.deepEqual(blocks.filter(({ tab }) => tab !== "all").map(({ id, tab }) => [id, tab]), [["waiting", undefined], ["top", "short"]]);
  assert.equal(gitlab.calls.filter((path) => path.includes("reviewer_username=me")).length, 1);
  await mock.close();
});

const DRAFT = "Новый чат с черновиком: ревью (не с телефона)";

test("MR без сессии предлагает начать её в своём проекте, без проекта создать его", async () => {
  const gitlab = fakeGitlab({ reviews: [mr(1)], own: [mr(2, { web_url: "https://gitlab.example/team/lost/-/merge_requests/2", references: { full: "team/lost!2" }, updated_at: "2026-01-10T07:00:00Z" })] });
  const { app, mock, block } = await setup({ gitlab, origins: { demo: "git@gitlab.example:team/app.git" }, mock: alone });
  await app.refreshAll();
  const you = block("you");
  assert.deepEqual(you.items.map(({ id }) => id), ["mr-1", "mr-2"]);
  const [start, draft] = you.items[0].menu;
  assert.deepEqual(you.items.map(({ menu }) => menu.map(({ title }) => title)), [["Запустить ревью", DRAFT, ...HIDE], ["Создать проект и продолжить", ...HIDE]]);
  assert.deepEqual(start.action, { extension: "start-chat" });
  assert.equal(draft.action.newAgent.project, "Pdemo");
  assert.equal(draft.action.newAgent.agent, undefined);
  assert.equal(draft.action.newAgent.draft.split("\n")[0], `Сначала выполни: ghostex link add ${mr(1).web_url}`);
  assert.deepEqual(you.items[1].menu[0].action, { extension: "start-project" });
  assert.deepEqual(rowsOf(you, "mr-1")[0].action, { openUrl: mr(1).web_url });
  assert.deepEqual(you.items.map(({ icon, badge }) => [icon, badge]), [["icons/review-blue.svg", "новое"], ["icons/own-green.svg", "к мержу"]]);
  assert.equal(you.items[1].subtitle, "lost!2 · Мой MR · 5 ч · сессии нет");
  assert.ok(you.items.every(({ subtitle }) => subtitle.includes(" · сессии нет")));
  assert.equal(block("actions").title, "Правая кнопка на MR: запуск сессии, скрыть");
  // With another computer in the settings each of them says where it starts.
  app.state.defaultMachine = "build-01";
  await app.publish();
  assert.deepEqual(block("you").items[0].menu.slice(0, 2).map(({ title }) => title), ["На этом компьютере: запустить ревью", "На этом компьютере: новый чат с черновиком, ревью (не с телефона)"]);
  // The panel only describes the action: the extension itself starts nothing.
  assert.ok(mock.requests.every((route) => /^(GET|PUT) \/api\/ext\/v1\/|^POST \/api\/listExtensions$/.test(route)));
  await mock.close();
});

test("секция над проектами: пять коротких строк, запуск в меню, остальное одной строкой", async () => {
  const reviews = Array.from({ length: 7 }, (_, i) => mr(i + 1));
  const links = { "Pdemo:Gidle": [{ kind: "pullRequest", url: mr(1).web_url }] };
  const { app, mock, block } = await setup({
    gitlab: fakeGitlab({ reviews, own: [mr(20, { updated_at: "2026-01-10T07:00:00Z" })] }), origins: { demo: "git@gitlab.example:team/app.git" },
    readLinks: async (ref) => ({ links: { items: links[ref] ?? [] } }),
  });
  await app.refreshAll();
  assert.deepEqual(mock.refused, []);
  const top = block("top");
  assert.deepEqual([top.title, top.folded, block("you").title], ["Ваш ход (8)", false, "Ваш ход (8)"]);
  // One question of an agent stands above, so four rows are left.
  assert.deepEqual(top.items.map(({ title }) => title), ["Пример 1", "Пример 2", "Пример 3", "Пример 4", "Ещё 4"]);
  assert.deepEqual(top.items.at(-1).action, { openView: "ghostex-my-work" });
  assert.deepEqual(top.items.slice(0, 2).map(({ subtitle }) => subtitle), ["app!1 · И. Примеров · Ревью · 4 ч · сессия простаивает", "app!2 · И. Примеров · Ревью · 4 ч · сессии нет"]);
  assert.deepEqual(top.items.map(({ icon, badge }) => [icon, badge]).slice(3), [["icons/review-blue.svg", "новое"], ["dots", undefined]]);
  // Not a session row: Ghostex draws those without the second line.
  assert.deepEqual([top.items[0].session, top.items[0].action], [undefined, { focusSession: "Pdemo:Gidle" }]);
  assert.deepEqual(top.items[0].menu.map(({ title }) => title), ["Открыть в GitLab", "Открыть сессию: Разбор логов (простаивает)", ...HIDE]);
  assert.deepEqual(top.items[1].action, { openUrl: mr(2).web_url });
  // This project has a coordinator and cli is granted, so the work starts immediately as a coordinator thread.
  assert.deepEqual(top.items[1].menu.map(({ title }) => title), ["Запустить у координатора: ревью", ...HIDE]);
  assert.deepEqual(top.items[1].menu[0].action, { extension: "start-thread" });
  assert.equal(top.items[1].menu[0].icon, "player-play");
  assert.deepEqual(mock.panels.at(-1).badge, { count: 9, tone: "urgent" });
  await mock.close();
});

test("строка: состояние отдельно от второй строки, возраст по ответу автора и сессия, которую откроет щелчок", () => {
  const ago = (hours) => new Date(START - hours * HOUR).toISOString();
  const item = (id, extra) => ({ id, url: mr(id).web_url, ref: `team/app!${id}`, title: `Пример ${id}`, updatedAt: ago(1), draft: false, ...extra });
  const session = (id, extra) => ({ session: `Pdemo:${id}`, projectId: "Pdemo", sessionId: id, title: id, role: "session", activity: "idle", lifecycleState: "running", awaitingAnswer: false, lastActiveAt: ago(1), work: null, ...extra });
  const source = (data) => ({ data, error: null, okAt: START });
  const state = {
    gitlab: source({
      reviews: [item(1, { summary: { approvedByMe: false, myLastAt: START - 50 * HOUR, theirLastAt: START - 26 * HOUR, theirLastKind: "push" } })],
      own: [item(2, { summary: { open: 2, toAnswer: 2 } }), item(3, { detailed_merge_status: "need_rebase" }), item(4, { detailed_merge_status: "ci_must_pass" })],
    }),
    github: source(null), projects: source([]), sessions: source([session("Gdone", { activity: "attention" }), session("Gold", { lifecycleState: "sleeping" }), session("Gzzz", { lifecycleState: "sleeping" })]),
    links: new Map([["Pdemo:Gdone", [mr(2).web_url]], ["Pdemo:Gold", [mr(2).web_url]], ["Pdemo:Gzzz", [mr(3).web_url]]]),
    repos: [], canOpen: true, canStart: true, now: START,
  };
  const lines = (panel, id) => Object.fromEntries(panel.blocks.find((block) => block.id === id).items.filter((row) => row.subtitle).map((row) => [row.title, [row.icon, row.badge, row.subtitle]]));
  assert.deepEqual(lines(renderPanels(state).sidebar, "top"), {
    "Пример 1": ["icons/review-yellow.svg", "новый пуш", "app!1 · Ревью · 1 дн · сессии нет"],
    "Пример 2": ["icons/own-yellow-session.svg", "2 треда", "app!2 · Мой MR · 1 ч · сессия закончила ход +1"],
    "Пример 3": ["icons/own-yellow-asleep.svg", "ребейз", "app!3 · Мой MR · 1 ч · сессия спит"],
    "Пример 4": ["icons/own-red.svg", "пайплайн упал", "app!4 · Мой MR · 1 ч · сессии нет"],
  });
  assert.deepEqual(lines(renderPanels(state).sidePanel, "you")["Пример 4"], ["icons/own-red.svg", "пайплайн упал", "app!4 · Мой MR · 1 ч · сессии нет"]);
  // Links that were not read say nothing about sessions.
  assert.equal(lines(renderPanels({ ...state, links: null }).sidebar, "top")["Пример 4"][2], "app!4 · Мой MR · 1 ч");
});

test("значок: метка у MR с сессией, бледный, когда продолжить её сейчас некому", () => {
  const at = new Date(START - HOUR).toISOString();
  const session = (id, extra) => ({ session: `Pdemo:${id}`, projectId: "Pdemo", sessionId: id, title: id, role: "session", activity: "idle", lifecycleState: "running", awaitingAnswer: false, lastActiveAt: at, work: null, ...extra });
  const asleep = { lifecycleState: "sleeping" };
  const source = (data) => ({ data, error: null, okAt: START });
  const { web_url: url } = mr(1);
  /** The icon of one MR in both lists. */
  const icon = ({ own = false, draft = false, sessions = [], linked = sessions, machines = [], ...state } = {}) => {
    const item = { id: 1, url, ref: "team/app!1", title: "Пример", updatedAt: at, draft, summary: { approvedByMe: false, myLastAt: 0, theirLastAt: 0 } };
    const panels = renderPanels({
      gitlab: source({ reviews: own ? [] : [item], own: own ? [item] : [] }), github: source(null), projects: source([]), sessions: source(sessions),
      links: new Map(linked.map(({ session }) => [session, [url]])), machines, repos: [], canOpen: true, canStart: true, now: START, ...state,
    });
    assert.deepEqual(checkPanel(panels.sidebar, ALL), []);
    const icons = panels.sidebar.blocks.flatMap(({ items = [] }) => items).filter(({ id }) => id === "mr-1" || id === "top-mr-1").map((row) => row.icon);
    assert.equal(new Set(icons).size, 1);
    return icons[0].replace(/^icons\/|\.svg$/g, "");
  };
  assert.equal(icon(), "review-blue");
  for (const extra of [{ activity: "working" }, { activity: "attention" }, {}, { awaitingAnswer: true }]) assert.equal(icon({ sessions: [session("G1", extra)] }), "review-blue-session");
  assert.equal(icon({ sessions: [session("G1", asleep)] }), "review-blue-asleep");
  assert.equal(icon({ sessions: [session("G1", asleep), session("G2")] }), "review-blue-session");
  assert.deepEqual([icon({ own: true, draft: true }), icon({ own: true, draft: true, sessions: [session("G1", asleep)] })], ["own-gray", "own-gray-asleep"]);
  assert.equal(icon({ hidden: new Map([[url, { mode: "forever" }]]), sessions: [session("G1", asleep)] }), "review-blue-asleep");

  const start = (extra) => ({ starts: new Map([[url, { at: START, ...extra }]]) });
  assert.equal(icon(start({ running: "thread" })), "review-blue-session");
  assert.equal(icon(start({ done: "сессия запущена" })), "review-blue-session");
  assert.equal(icon(start({ title: "Не запущено", detail: "нет места" })), "review-blue");
  assert.equal(icon(start({ title: "Не ответил", detail: "вовремя", unsure: true })), "review-blue-session");

  const boss = (extra) => session("Gboss", { role: "coordinator", ...extra });
  const handed = new Map([[url, { session: "Pdemo:Gboss", at: START - HOUR }]]);
  assert.equal(icon({ handed }), "review-blue-session");
  assert.equal(icon({ handed, sessions: [boss({ lastActiveAt: new Date(START).toISOString() })], linked: [] }), "review-blue-session");
  assert.equal(icon({ handed, sessions: [boss({ ...asleep, lastActiveAt: new Date(START).toISOString() })], linked: [] }), "review-blue-asleep");

  const far = { ...session("Gfar", { activity: "working" }), session: "S0h:P1:Gfar", projectId: "S0h:P1", machine: "S0h" };
  const machine = (error) => [{ id: "S0h", name: "build-01", projects: [], sessions: [far], links: new Map([[far.session, [url]]]), okAt: START, error }];
  assert.deepEqual([icon({ machines: machine(null) }), icon({ machines: machine("нет связи") })], ["review-blue-session", "review-blue-asleep"]);
});

test("для каждого цвета есть значок без метки, с меткой и бледный", () => {
  const files = ["review", "own"].flatMap((kind) => ["red", "yellow", "blue", "green", "gray"].flatMap((color) => ["", "-session", "-asleep"].map((mark) => `icons/${kind}-${color}${mark}.svg`)));
  assert.deepEqual(files.filter((file) => !existsSync(new URL(`../${file}`, import.meta.url))), []);
});

test("когда ничего не ждёт, над проектами пусто, бейдж сброшен, а вкладка Кратко не пустая", async () => {
  const { app, mock, block } = await setup({ gitlab: fakeGitlab({}), githubApi: async (path) => (path === "user" ? { login: "me" } : []), mock: { sessions: [] } });
  await app.refreshAll();
  const { sections } = JSON.parse(await readFile(new URL("../ghostex-extension.json", import.meta.url))).sidebar;
  assert.deepEqual(sections.map((section) => section.block), ["waiting", "top"]);
  assert.deepEqual(sections.map((section) => block(section.block)), [undefined, undefined]);
  assert.equal(block("waiting-none").type, "empty");
  assert.deepEqual([block("short-empty").tab, block("short-empty").title], ["short", "Срочных дел нет"]);
  assert.equal(mock.panels.at(-1).badge, null);
  assert.equal("badge" in mock.sidePanels.at(-1), false);
  await mock.close();
});

test("без разрешения на запуск агентов пропадает только запуск", async () => {
  const origins = { demo: "git@gitlab.example:team/app.git" };
  const granted = ["projects.read", "sessions.read", "sessions.open", "exec", "network", "cli"];
  const { app, mock, block } = await setup({ origins, mock: { ...alone, granted } });
  await app.refreshAll();
  assert.deepEqual(mock.refused, []);
  assert.deepEqual(block("you").items.map((item) => [item.id, item.menu.map(({ title }) => title)]), [["mr-2", HIDE], ["mr-1", HIDE]]);
  assert.equal(block("actions").title, "Правая кнопка на MR: скрыть");
  assert.match(block("permissions").text, /Start agents/);
  await mock.close();
});

test("новая связь сессии с MR видна после события, а не через три минуты", async () => {
  const links = {};
  const asked = [];
  const { app, mock, clock, block } = await setup({ readLinks: async (ref) => (asked.push(ref), { links: { items: links[ref] ?? [] } }) });
  await app.refreshAll();
  assert.equal(block("agents").items.length, 1);
  asked.length = 0;
  links["Pdemo:Gwork"] = [{ kind: "pullRequest", url: mr(1).web_url }];
  app.onEvent({ type: "sessionsChanged", sessions: ["Pdemo:Gwork"] });
  await app.tick();
  assert.deepEqual(asked, []);
  clock.now += 10_000;
  await app.tick();
  assert.deepEqual(asked, ["Pdemo:Gwork"]);
  assert.deepEqual(block("agents").items.map((item) => item.id), ["mr-1", "mr-1-Gwork"]);
  app.stop();
  await mock.close();
});

test("минуты в панели идут между опросами без новых запросов", async () => {
  const gitlab = fakeGitlab({ reviews: [mr(1, { updated_at: new Date(START - 5 * 60_000).toISOString() })] });
  const { app, mock, clock, block } = await setup({ gitlab, mock: { preferences: { gitlabMinutes: 5 } } });
  await app.refreshAll();
  // The first tick has nothing left to read: everything was just read.
  await app.tick();
  const subtitle = () => rowsOf(block("you"), "mr-1")[0].subtitle;
  assert.match(subtitle(), / · 5 мин · /);
  const calls = gitlab.calls.length;
  const published = mock.panels.length;
  clock.now += 5_000;
  await app.tick();
  assert.equal(mock.panels.length, published);
  clock.now += 55_000;
  await app.tick();
  assert.match(subtitle(), / · 6 мин · /);
  assert.equal(gitlab.calls.length, calls);
  app.stop();
  await mock.close();
});

test("ошибка GitLab оставляет прежние данные с временем и не трогает остальные блоки", async () => {
  const { app, gitlab, mock, clock, block } = await setup();
  await app.refreshAll();
  clock.now += HOUR;
  gitlab.broken = "glab: 401 Unauthorized (HTTP 401)";
  await app.refreshAll();
  const [problem] = block("problems").items;
  assert.equal(problem.title, "GitLab: истёк вход, выполните glab auth login");
  assert.match(problem.subtitle, /^Показаны данные на \d\d:\d\d$/);
  assert.equal(block("you").title, "Ваш ход (3)");
  assert.equal(block("agents").title, "Агенты работают (1)");
  gitlab.broken = null;
  await app.refreshAll();
  assert.equal(block("problems"), undefined);
  await mock.close();
});

test("первый сетевой сбой не показан, второй подряд показан, удачный опрос начинает счёт заново", async () => {
  const pull = { id: 9, number: 5, title: "Пример PR", html_url: "https://github.com/acme/lib/pull/5", user: { login: "me" }, updated_at: "2026-01-10T08:00:00Z" };
  let githubBroken = false;
  const { app, gitlab, mock, block } = await setup({
    githubApi: async (path) => {
      if (githubBroken) throw new Error("error connecting to api.github.com check your internet connection or https://githubstatus.com");
      return path === "user" ? { login: "me" } : [pull];
    },
  });
  const lost = "dial tcp: lookup gitlab.example: i/o timeout";
  const titles = () => block("problems")?.items.map(({ title }) => title);
  await app.refreshAll();
  const before = block("you").title;
  gitlab.broken = lost;
  githubBroken = true;
  await app.refreshAll();
  assert.equal(titles(), undefined);
  assert.equal(block("you").title, before);
  await app.refreshAll();
  assert.deepEqual(titles(), ["GitLab: нет сети", "GitHub: нет сети"]);
  gitlab.broken = null;
  githubBroken = false;
  await app.refreshAll();
  assert.equal(titles(), undefined);
  gitlab.broken = lost;
  await app.refreshAll();
  assert.equal(titles(), undefined);
  app.stop();
  await mock.close();
});

test("ошибка с первого запроса показывает причину, а не пустой список", async () => {
  const gitlab = fakeGitlab({});
  gitlab.broken = 'Get "https://gitlab.example/api/v4/user": dial tcp: lookup gitlab.example: no such host';
  const { app, mock, block } = await setup({ gitlab });
  await app.refreshAll();
  assert.deepEqual([block("problems").items[0].title, block("problems").items[0].subtitle], ["GitLab: нет сети", "Данных пока нет"]);
  assert.equal(block("you").title, "Ваш ход (1)");
  // The section doesn't pass an unread list off as "nothing to do".
  assert.equal(block("top").items[0].title, "GitLab: нет сети");
  await mock.close();
});

test("ошибка GitHub не трогает GitLab, список PR остаётся", async () => {
  let broken = false;
  const pull = { id: 9, number: 5, title: "Пример PR", html_url: "https://github.com/acme/lib/pull/5", user: { login: "me" }, updated_at: "2026-01-10T08:00:00Z" };
  const { app, mock, block } = await setup({
    githubApi: async (path) => {
      if (broken) throw Object.assign(new Error("gh: Bad credentials (HTTP 401)"), { command: "gh" });
      return path === "user" ? { login: "me" } : [pull];
    },
  });
  await app.refreshAll();
  broken = true;
  await app.refreshAll();
  assert.equal(block("problems").items[0].title, "GitHub: истёк вход, выполните gh auth login");
  assert.equal(block("others").title, "Ждём других (1)");
  assert.equal(block("you").title, "Ваш ход (2)");
  await mock.close();
});

test("подробности перечитываются только у изменившихся MR", async () => {
  const gitlab = fakeGitlab({ reviews: [mr(1), mr(3)], own: [mr(2)] });
  const clock = { now: START };
  const client = createGitlab({ api: gitlab.api, now: () => clock.now });
  await client.refresh();
  assert.equal(gitlab.detailCalls(), 3);
  clock.now += 90_000;
  await client.refresh();
  assert.equal(gitlab.detailCalls(), 3);
  // A push moves the head even when updated_at stays (GitLab throttles it).
  gitlab.reviews[0] = mr(1, { sha: "new" });
  await client.refresh();
  assert.equal(gitlab.detailCalls(), 4);
  // Just updated: what GitLab adds a minute later does not move updated_at, so it is read again.
  gitlab.reviews[0] = mr(1, { sha: "new", updated_at: new Date(clock.now).toISOString() });
  await client.refresh();
  clock.now += 90_000;
  await client.refresh();
  assert.equal(gitlab.detailCalls(), 6);
  clock.now += 10 * 60_000;
  await client.refresh();
  await client.refresh();
  assert.equal(gitlab.detailCalls(), 7);
  clock.now += HOUR;
  await client.refresh();
  assert.equal(gitlab.detailCalls(), 10);
});

test("непроверенный статус своего MR уточняется отдельным запросом", async () => {
  const gitlab = fakeGitlab({ own: [mr(2, { detailed_merge_status: "unchecked" })] });
  const { data } = await createGitlab({ api: gitlab.api, now: () => START }).refresh();
  assert.equal(data.own[0].detailed_merge_status, "need_rebase");
});

test("списки длиннее страницы читаются целиком, панель не превышает предел", async () => {
  const many = (from, count) => Array.from({ length: count }, (_, i) => mr(from + i, { title: "Очень длинное название ".repeat(20) }));
  const { app, mock, block } = await setup({ gitlab: fakeGitlab({ reviews: many(1, 130), own: many(1000, 230) }) });
  await app.refreshAll();
  assert.deepEqual(mock.refused, []);
  assert.equal(block("you").title, "Ваш ход (361)");
  assert.match(block("you").items.at(-1).title, /^Не поместилось строк: \d+$/);
  await mock.close();
});

test("в меню сначала не помещается черновик, потом скрытие, потом запуск у давних MR, и панель об этом говорит", async () => {
  const show = async (count) => {
    const old = Array.from({ length: count }, (_, i) => mr(i + 10, { updated_at: "2025-01-10T08:00:00Z" }));
    const { app, mock, block } = await setup({ gitlab: fakeGitlab({ reviews: [mr(1), ...old] }), origins: { demo: "git@gitlab.example:team/app.git" }, mock: alone });
    await app.refreshAll();
    assert.deepEqual(mock.refused, []);
    assert.equal(block("old").items.length, count);
    await mock.close();
    const menu = (id) => (block(id).items.at(-1).menu ?? []).map(({ title }) => title);
    return [menu("you"), menu("old"), block("lost")?.text];
  };
  const all = ["Запустить ревью", DRAFT, ...HIDE];
  assert.deepEqual(await show(30), [all, all, undefined]);
  // The long draft goes first: the short item beside it starts the same.
  assert.deepEqual(await show(64), [all, ["Запустить ревью", ...HIDE], "Не поместилось в меню: новый чат с черновиком (Давно без движения)."]);
  assert.deepEqual(await show(120), [["Запустить ревью", ...HIDE], ["Запустить ревью"], "Не поместилось в меню: новый чат с черновиком (Давно без движения, Ваш ход); скрытие (Давно без движения)."]);
  assert.deepEqual(await show(160), [["Запустить ревью", ...HIDE], [], "Не поместилось в меню: новый чат с черновиком (Ваш ход); запуск сессии (Давно без движения); скрытие (Давно без движения)."]);
});

test("без разрешений панель работает в урезанном виде и называет их", async () => {
  const links = async () => ({ links: { items: [{ kind: "pullRequest", url: mr(2).web_url }] } });
  const { app, gitlab, mock, block } = await setup({ mock: { granted: ["sessions.read", "projects.read"] }, readLinks: links });
  await app.refreshAll();
  assert.deepEqual(mock.refused, []);
  assert.match(block("permissions").text, /Open projects and sessions, Start agents, System commands, Network access, Ghostex CLI/);
  assert.equal(block("problems").items[0].title, "GitLab: нет разрешения");
  assert.deepEqual(gitlab.calls, []);
  await mock.close();
});

test("сбой ghostex link list убирает только переходы в сессию", async () => {
  const { app, mock, block } = await setup({ readLinks: async () => { throw new Error("Could not read local gxserver auth token"); } });
  await app.refreshAll();
  assert.equal(block("you").title, "Ваш ход (3)");
  assert.equal(block("agents").title, "Агенты работают (1)");
  await mock.close();
});

test("пустой блок «Ждут вашего ответа» без устаревшей оговорки про координаторов", async () => {
  const { app, mock, block } = await setup({ mock: { sessions: [] } });
  await app.refreshAll();
  assert.deepEqual([block("waiting-none").type, block("waiting-none").title, block("waiting-none").subtitle], ["empty", "Никто не ждёт ответа", undefined]);
  await mock.close();
});

test("вопросы координатора и запросы одобрения попадают в «Ждут вашего ответа» и в секцию над проектами", async () => {
  const sessions = [
    { session: "Pdemo:Gcoord", projectId: "Pdemo", sessionId: "Gcoord", title: "Релиз 2.0", role: "coordinator", activity: "idle", lifecycleState: "sleeping", awaitingAnswer: false, awaitingApproval: false, pendingQuestionCount: 2, lastActiveAt: "2026-01-10T09:00:00Z", work: null },
    { session: "Pdemo:Gappr", projectId: "Pdemo", sessionId: "Gappr", title: "Обновление зависимостей", role: "session", activity: "attention", lifecycleState: "running", awaitingAnswer: false, awaitingApproval: true, pendingQuestionCount: 0, lastActiveAt: "2026-01-10T10:00:00Z", work: null },
  ];
  const links = { "Pdemo:Gappr": [{ kind: "pullRequest", url: mr(1).web_url }] };
  const { app, mock, block } = await setup({ mock: { sessions }, readLinks: async (ref) => ({ links: { items: links[ref] ?? [] } }) });
  await app.refreshAll();
  assert.deepEqual(mock.refused, []);
  const waiting = block("waiting");
  assert.equal(waiting.title, "Ждут вашего ответа (2)");
  assert.deepEqual(waiting.items.map(({ title, trailing }) => [title, trailing]), [
    ["Координатор: Релиз 2.0", "Демо · 2 вопроса"],
    ["Пример 1", undefined],
    ["↳ Обновление зависимостей", "ждёт одобрения"],
  ]);
  assert.equal(waiting.items[1].subtitle, "app!1 · И. Примеров · Ревью · 4 ч");
  assert.deepEqual([waiting.items[2].session, waiting.items[2].trailing], ["Pdemo:Gappr", "ждёт одобрения"]);
  assert.ok(mock.sidePanels.at(-1).blocks.find(({ id }) => id === "waiting").items.some(({ title }) => title === "Координатор: Релиз 2.0"));
  assert.deepEqual(mock.panels.at(-1).badge, { count: 4, tone: "urgent" });
  await mock.close();
});

test("подписи сессии в строке над проектами различают вопросы и одобрение", () => {
  const src = (data) => ({ data, error: null, okAt: START });
  const item = (id) => ({ id, url: mr(id).web_url, ref: `team/app!${id}`, title: `Пример ${id}`, updatedAt: "2026-01-10T08:00:00Z", draft: false });
  const state = {
    gitlab: src({ reviews: [item(1), item(2)], own: [] }),
    github: src(null), projects: src([]),
    sessions: src([
      { session: "Pdemo:Gq", projectId: "Pdemo", sessionId: "Gq", title: "Q", role: "thread", activity: "idle", lifecycleState: "running", awaitingAnswer: false, awaitingApproval: false, pendingQuestionCount: 2, lastActiveAt: "2026-01-10T09:00:00Z", work: null },
      { session: "Pdemo:Ga", projectId: "Pdemo", sessionId: "Ga", title: "A", role: "session", activity: "idle", lifecycleState: "running", awaitingAnswer: false, awaitingApproval: true, pendingQuestionCount: 0, lastActiveAt: "2026-01-10T09:00:00Z", work: null },
    ]),
    links: new Map([["Pdemo:Gq", [mr(1).web_url]], ["Pdemo:Ga", [mr(2).web_url]]]),
    repos: [], canOpen: true, canStart: true, now: START,
  };
  const { sidebar } = renderPanels(state);
  const top = sidebar.blocks.find((block) => block.id === "top");
  const waiting = sidebar.blocks.find((block) => block.id === "waiting");
  assert.equal(top, undefined);
  assert.deepEqual(waiting.items.filter(({ subtitle }) => subtitle).map(({ id }) => id), ["mr-1", "mr-2"]);
  assert.deepEqual(waiting.items.filter(({ session }) => session).map(({ trailing }) => trailing), ["2 вопроса", "ждёт одобрения"]);
});

test("readSessionLinks отфильтровывает source=thread и не-pullRequest ссылки, оставляя собственные", async () => {
  const { found, failure } = await readSessionLinks(["Pdemo:Gboss"], async () => ({
    links: {
      items: [
        { kind: "pullRequest", source: "thread", url: "https://gitlab.example/team/app/-/merge_requests/1" },
        { kind: "pullRequest", source: "user", url: "https://gitlab.example/team/app/-/merge_requests/2" },
        { kind: "pullRequest", source: "branch", url: "https://gitlab.example/team/app/-/merge_requests/3" },
        { kind: "pullRequest", source: "agentReported", url: "https://gitlab.example/team/app/-/merge_requests/4" },
        { kind: "pullRequest", url: "https://gitlab.example/team/app/-/merge_requests/5" },
        { kind: "issue", source: "user", url: "https://gitlab.example/team/app/-/issues/6" },
      ],
    },
  }));
  assert.equal(failure, null);
  assert.deepEqual(found.get("Pdemo:Gboss"), [
    "https://gitlab.example/team/app/-/merge_requests/2",
    "https://gitlab.example/team/app/-/merge_requests/3",
    "https://gitlab.example/team/app/-/merge_requests/4",
    "https://gitlab.example/team/app/-/merge_requests/5",
  ]);
});

test("координатор с вопросом и ссылками на два MR показан одной строкой и не раздувает badge", async () => {
  const base = fakeGitlab({ reviews: [mr(1), mr(2)], own: [] });
  base.discussions[2] = [{ notes: [{ author: { id: 1 }, created_at: "2026-01-10T09:00:00Z", body: "ок", system: false }] }];
  const gitlab = {
    ...base,
    api: async (path) => (path.endsWith("/1/approvals") ? { approved_by: [{ user: { id: 1 }, approved_at: "2026-01-10T09:00:00Z" }] } : base.api(path)),
  };
  const sessions = [
    { session: "Pdemo:Gshop", projectId: "Pdemo", sessionId: "Gshop", title: "Shop", role: "coordinator", activity: "idle", lifecycleState: "running", awaitingAnswer: false, awaitingApproval: false, pendingQuestionCount: 1, lastActiveAt: "2026-01-10T10:00:00Z", work: null },
    { session: "Pdemo:Grev1", projectId: "Pdemo", sessionId: "Grev1", title: "Ревью 1", role: "thread", activity: "idle", lifecycleState: "running", awaitingAnswer: false, awaitingApproval: false, pendingQuestionCount: 0, lastActiveAt: "2026-01-10T09:30:00Z", work: null },
    { session: "Pdemo:Grev2", projectId: "Pdemo", sessionId: "Grev2", title: "Ревью 2", role: "thread", activity: "idle", lifecycleState: "sleeping", awaitingAnswer: false, awaitingApproval: false, pendingQuestionCount: 0, lastActiveAt: "2026-01-10T08:30:00Z", work: null },
  ];
  const links = {
    "Pdemo:Gshop": [
      { kind: "pullRequest", source: "thread", url: mr(1).web_url },
      { kind: "pullRequest", source: "thread", url: mr(2).web_url },
      { kind: "pullRequest", source: "branch", url: mr(1).web_url },
    ],
    "Pdemo:Grev1": [{ kind: "pullRequest", source: "user", url: mr(1).web_url }],
    "Pdemo:Grev2": [{ kind: "pullRequest", source: "user", url: mr(2).web_url }],
  };
  const { app, mock, block } = await setup({
    gitlab,
    githubApi: async (path) => (path === "user" ? { login: "me" } : []),
    mock: { sessions },
    readLinks: async (ref) => ({ links: { items: links[ref] ?? [] } }),
  });
  await app.refreshAll();
  assert.deepEqual(mock.refused, []);
  assert.equal(block("waiting").title, "Ждут вашего ответа (1)");
  assert.deepEqual(block("waiting").items.map(({ title, trailing }) => [title, trailing]), [["Координатор: Shop", "Демо · 1 вопрос"]]);
  assert.deepEqual(mock.panels.at(-1).badge, { count: 1, tone: "urgent" });
  const others = block("others");
  assert.equal(others.title, "Ждём других (2)");
  assert.deepEqual(others.items.map(({ id, title, badge }) => [id, title, badge]), [
    ["mr-1", "Пример 1", "одобрено"],
    ["mr-2", "Пример 2", "ход автора"],
  ]);
  assert.ok(others.items.every(({ session }) => session !== "Pdemo:Gshop"));
  await mock.close();
});

test("Ghostex 14.0.0: вопрос треда, повторённый у координатора, считается в badge один раз, обе строки видны", async () => {
  const sessions = [
    { session: "Pdemo:Gboss", projectId: "Pdemo", sessionId: "Gboss", title: "Shop", role: "coordinator", coordinator: null, activity: "idle", lifecycleState: "running", awaitingAnswer: false, awaitingApproval: false, pendingQuestionCount: 1, lastActiveAt: "2026-01-10T10:00:00Z", work: null },
    { session: "Pdemo:Grev", projectId: "Pdemo", sessionId: "Grev", title: "Ревью 1", role: "thread", coordinator: "Pdemo:Gboss", activity: "working", lifecycleState: "running", awaitingAnswer: true, awaitingApproval: false, pendingQuestionCount: 0, lastActiveAt: "2026-01-10T09:30:00Z", work: null },
  ];
  const links = { "Pdemo:Grev": [{ kind: "pullRequest", source: "user", url: mr(1).web_url }] };
  const { app, mock, block } = await setup({
    gitlab: fakeGitlab({ reviews: [mr(1)], own: [] }),
    githubApi: async (path) => (path === "user" ? { login: "me" } : []),
    mock: { sessions },
    readLinks: async (ref) => ({ links: { items: links[ref] ?? [] } }),
  });
  await app.refreshAll();
  assert.deepEqual(mock.refused, []);
  assert.equal(block("waiting").title, "Ждут вашего ответа (1)");
  assert.deepEqual(block("waiting").items.map(({ session, title, trailing }) => [session, title, trailing]), [
    [undefined, "Пример 1", undefined],
    ["Pdemo:Grev", "↳ Ревью 1", "ждёт ответа"],
    ["Pdemo:Gboss", "↳ Координатор: Shop", "1 вопрос"],
  ]);
  assert.deepEqual(mock.panels.at(-1).badge, { count: 1, tone: "urgent" });
  await mock.close();
});

test("кириллическое слово «Координатор» в названии не дублируется ни в ожидании, ни в простаивающих", () => {
  const src = (data) => ({ data, error: null, okAt: START });
  const sessions = [
    { session: "Pdemo:GblogAsk", projectId: "Pdemo", sessionId: "GblogAsk", title: "Координатор blog", role: "coordinator", activity: "idle", lifecycleState: "running", awaitingAnswer: false, awaitingApproval: false, pendingQuestionCount: 1, lastActiveAt: "2026-01-10T10:00:00Z", work: null },
    { session: "Pdemo:GshopAsk", projectId: "Pdemo", sessionId: "GshopAsk", title: "Shop", role: "coordinator", activity: "idle", lifecycleState: "running", awaitingAnswer: false, awaitingApproval: false, pendingQuestionCount: 1, lastActiveAt: "2026-01-10T09:00:00Z", work: null },
    { session: "Pdemo:GblogIdle", projectId: "Pdemo", sessionId: "GblogIdle", title: "Координатор blog", role: "coordinator", activity: "idle", lifecycleState: "running", awaitingAnswer: false, awaitingApproval: false, pendingQuestionCount: 0, lastActiveAt: "2026-01-09T10:00:00Z", work: null },
    { session: "Pdemo:GshopIdle", projectId: "Pdemo", sessionId: "GshopIdle", title: "Shop", role: "coordinator", activity: "idle", lifecycleState: "running", awaitingAnswer: false, awaitingApproval: false, pendingQuestionCount: 0, lastActiveAt: "2026-01-09T09:00:00Z", work: null },
  ];
  const state = {
    gitlab: src({ reviews: [], own: [] }),
    github: src(null),
    projects: src([{ projectId: "Pdemo", title: "Демо" }]),
    sessions: src(sessions),
    links: new Map(),
    repos: [],
    canOpen: true,
    canStart: true,
    now: START,
  };
  const { sidebar } = renderPanels(state);
  const waiting = sidebar.blocks.find((block) => block.id === "waiting");
  const idle = sidebar.blocks.find((block) => block.id === "idle");
  assert.deepEqual(waiting.items.map(({ title, trailing }) => [title, trailing]), [
    ["Координатор blog", "Демо · 1 вопрос"],
    ["Координатор: Shop", "Демо · 1 вопрос"],
  ]);
  assert.deepEqual(idle.items.filter(({ session }) => session).map(({ title, trailing }) => [title, trailing]), [
    ["Координатор blog", "1 дн"],
    ["Shop", "координатор"],
  ]);
});

test("строка ожидания называет проект: координатор и сессия, местные и с другого компьютера", () => {
  const src = (data) => ({ data, error: null, okAt: START });
  const session = (id, title, extra = {}) => ({ session: `P:${id}`, projectId: "P", sessionId: id, title, role: "coordinator", activity: "idle", lifecycleState: "running", awaitingAnswer: false, awaitingApproval: false, pendingQuestionCount: 1, lastActiveAt: "2026-01-10T10:00:00Z", work: null, ...extra });
  const remote = { session: "S1:P:Gfar", projectId: "S1:P", sessionId: "Gfar", machine: "S1" };
  const rows = (sessions) => {
    const state = {
      gitlab: src({ reviews: [], own: [] }),
      github: src(null),
      projects: src([{ projectId: "P", title: "hr-portal" }]),
      sessions: src(sessions.filter(({ machine }) => !machine)),
      machines: [{ id: "S1", name: "ulm-01-dev", projects: [{ projectId: "S1:P", title: "billing" }], sessions: sessions.filter(({ machine }) => machine), links: new Map() }],
      links: new Map(),
      repos: [],
      canOpen: true,
      canStart: true,
      now: START,
    };
    return renderPanels(state).sidePanel.blocks.find((block) => block.id === "waiting").items.map(({ title, trailing }) => [title, trailing]);
  };
  const shown = (title, extra) => rows([session("G1", title, extra)])[0];
  assert.deepEqual(shown("REMOTE ulm-dev"), ["Координатор: REMOTE ulm-dev", "hr-portal · 1 вопрос"]);
  assert.deepEqual(shown("Координатор billing", remote), ["Координатор billing", "billing · ulm-01-dev · 1 вопрос"]);
  assert.deepEqual(shown("Координатор hr-portal"), ["Координатор hr-portal", "hr-portal · 1 вопрос"]);
  assert.deepEqual(shown("Выбор формата", { role: "session" }), ["Сессия: Выбор формата", "hr-portal · 1 вопрос"]);
  assert.deepEqual(shown("Выбор формата", { ...remote, role: "session" }), ["Сессия: Выбор формата", "billing · ulm-01-dev · 1 вопрос"]);
  assert.deepEqual(shown("Без проекта", { projectId: "Pgone" }), ["Координатор: Без проекта", "1 вопрос"]);
});

test("длинное название проекта справа укорачивается", () => {
  const src = (data) => ({ data, error: null, okAt: START });
  const state = {
    gitlab: src({ reviews: [], own: [] }),
    github: src(null),
    projects: src([{ projectId: "P", title: "deckhouse-commercial-portal" }]),
    sessions: src([{ session: "P:G1", projectId: "P", sessionId: "G1", title: "Выбор", role: "session", activity: "idle", lifecycleState: "running", pendingQuestionCount: 1, lastActiveAt: "2026-01-10T10:00:00Z", work: null }]),
    links: new Map(),
    repos: [],
    canOpen: true,
    canStart: true,
    now: START,
  };
  const waiting = renderPanels(state).sidePanel.blocks.find((block) => block.id === "waiting");
  assert.equal(waiting.items[0].trailing, "deckhouse-commercia… · 1 вопрос");
});

test("под MR строки только у сессий, которые спрашивают, работают или закончили ход; остальные во второй строке MR", () => {
  const src = (data) => ({ data, error: null, okAt: START });
  const { web_url: url } = mr(1);
  const KINDS = { asks: { pendingQuestionCount: 1 }, working: { activity: "working" }, finished: { activity: "attention" }, idle: {}, asleep: { lifecycleState: "sleeping" } };
  /** The second line of the MR, the rows under it and its menu, for sessions of these statuses. */
  const shown = (statuses, { lost = false } = {}) => {
    const sessions = statuses.map((status, i) => ({ session: `${lost ? "S1:" : ""}Pdemo:G${i}`, projectId: lost ? "S1:Pdemo" : "Pdemo", sessionId: `G${i}`, ...(lost && { machine: "S1" }), title: `G${i}`, role: "thread", activity: "idle", lifecycleState: "running", awaitingAnswer: false, lastActiveAt: "2026-01-10T09:00:00Z", work: null, ...KINDS[status] }));
    const panels = renderPanels({
      gitlab: src({ reviews: [], own: [{ id: 1, url, ref: "team/app!1", title: "Пример", updatedAt: "2026-01-10T08:00:00Z", draft: false, summary: {} }] }),
      github: src(null), projects: src([]), sessions: src(lost ? [] : sessions),
      machines: lost ? [{ id: "S1", name: "ulm-01-dev", error: "нет связи", projects: [], sessions, links: new Map() }] : [],
      links: new Map(sessions.map(({ session }) => [session, [url]])), repos: [], canOpen: true, canStart: true, now: START,
    });
    assert.deepEqual(checkPanel(panels.sidebar, ALL), []);
    const [row, ...under] = panels.sidePanel.blocks.flatMap(({ items = [] }) => items).filter(({ id }) => id?.startsWith("mr-1"));
    return { line: row.subtitle.replace("app!1 · Мой MR · 4 ч", ""), under: under.map(({ title, trailing }) => [title, trailing].filter(Boolean).join(" | ")), menu: row.menu.map((item) => item.title).filter((title) => title.startsWith("Открыть сессию")) };
  };
  const lineAndRows = (...args) => { const { line, under } = shown(...args); return [line, under]; };

  assert.deepEqual(lineAndRows(["asleep"]), [" · сессия спит", []]);
  assert.deepEqual(lineAndRows(["idle"]), [" · сессия простаивает", []]);
  for (const [status, n, words] of [["asleep", 2, "2 сессии спят"], ["asleep", 7, "7 сессий спят"], ["asleep", 21, "21 сессия спит"], ["idle", 2, "2 сессии простаивают"], ["idle", 5, "5 сессий простаивают"]]) assert.deepEqual(lineAndRows(Array(n).fill(status)), [` · ${words}`, []]);
  for (const [n, words] of [[2, "2 неактивные сессии"], [7, "7 неактивных сессий"], [21, "21 неактивная сессия"]]) assert.deepEqual(lineAndRows(["idle", ...Array(n - 1).fill("asleep")]), [` · ${words}`, []]);
  assert.deepEqual(lineAndRows(["asks", "working", "finished", "idle", "asleep"]), [" · ещё 2 неактивные", ["↳ G0 | 1 вопрос", "↳ G1 | работает", "↳ G2 | закончила ход"]]);
  assert.deepEqual(lineAndRows(["working", "asks"]), ["", ["↳ G1 | 1 вопрос", "↳ G0 | работает"]]);
  for (const [n, words] of [[1, "1 неактивная"], [5, "5 неактивных"], [21, "21 неактивная"]]) assert.equal(shown(["working", ...Array(n).fill("asleep")]).line, ` · ещё ${words}`);

  const many = shown(Array(11).fill("asleep"));
  assert.deepEqual([many.line, many.under, many.menu.length, many.menu[0]], [" · 11 сессий спят", [], 9, "Открыть сессию: G0 (спит)"]);
  const busy = shown(Array(8).fill("working"));
  assert.deepEqual([busy.line, busy.under.length, busy.under.at(-1)], ["", 7, "Ещё сессий: 2"]);

  // Without a connection the last known state counts.
  const lost = shown(["asks", "idle"], { lost: true });
  assert.deepEqual([lost.line, lost.under, lost.menu], [" · ещё 1 неактивная", ["↳ G0 | ulm-01-dev · нет связи"], ["Открыть сессию: G0 (нет связи)", "Открыть сессию: G1 (нет связи)"]]);
  assert.deepEqual(lineAndRows(["idle"], { lost: true }), [" · нет связи", []]);
  assert.deepEqual(lineAndRows(["asleep", "asleep"], { lost: true }), [" · 2 неактивные сессии", []]);
});

test("badge: состояния, скрытые MR, ошибки, PATCH в моке и валидация схемы", async () => {
  assert.deepEqual(panelBadge({ waiting: [], you: [1, 2] }, {}), { count: 2, tone: "attention" });
  assert.deepEqual(panelBadge({ waiting: [1], you: [2, 3] }, {}), { count: 3, tone: "urgent" });
  assert.deepEqual(panelBadge({ waiting: [], you: [] }, { gitlab: { error: null }, github: { error: null }, sessions: { error: null } }), null);
  assert.deepEqual(panelBadge({ waiting: [], you: [] }, { gitlab: { error: "нет сети" } }), { tone: "urgent" });
  const doc = { schema: 1, title: "Т", blocks: [] };
  assert.deepEqual(checkPanel({ ...doc, badge: { count: 2, tone: "attention" } }, ALL, { surface: "sidebar" }), []);
  assert.deepEqual(checkPanel({ ...doc, badge: {} }, ALL, { surface: "sidebar" }), []);
  assert.deepEqual(checkPanel({ ...doc, badge: null }, ALL, { surface: "sidebar" }), []);
  assert.ok(checkPanel({ ...doc, badge: { count: 1 } }, ALL, { surface: "sidePanel" }).length > 0);
  assert.ok(checkPanel({ ...doc, badge: null }, ALL, { surface: "sidePanel" }).length > 0);
  assert.ok(checkPanel({ ...doc, badge: { count: 1 } }, ALL, { panelFile: true }).length > 0);
  assert.ok(checkPanel({ ...doc, badge: { count: -1 } }, ALL, { surface: "sidebar" }).length > 0);
  assert.ok(checkPanel({ ...doc, badge: { tone: "info" } }, ALL, { surface: "sidebar" }).length > 0);
  const mock = await startMock();
  const headers = { authorization: "Bearer mock-token", "content-type": "application/json" };
  const put = await fetch(`${mock.url}/api/ext/v1/panel?surface=sidebar`, { method: "PUT", headers, body: JSON.stringify({ document: { ...doc, badge: { count: 2, tone: "attention" } } }) });
  assert.equal(put.status, 200);
  const patch = await fetch(`${mock.url}/api/ext/v1/panel?surface=sidebar`, { method: "PATCH", headers, body: JSON.stringify({ badge: null, baseRevision: 1 }) });
  assert.equal(patch.status, 200);
  assert.equal(mock.panels.at(-1).badge, null);
  const badPatch = await fetch(`${mock.url}/api/ext/v1/panel?surface=sidePanel`, { method: "PATCH", headers, body: JSON.stringify({ badge: { count: 1 } }) });
  assert.equal(badPatch.status, 400);
  await mock.close();
});

test("messageCoordinator: без cli работает через sessions.open (с agents.start и без него), без sessions.open откат на newAgent", async () => {
  const origins = { demo: "git@gitlab.example:team/app.git" };
  for (const granted of [["projects.read", "sessions.read", "sessions.open", "exec", "network"], ["projects.read", "sessions.read", "sessions.open", "agents.start", "exec", "network"]]) {
    const made = await setup({ origins, mock: { granted } });
    await made.app.refreshAll();
    assert.deepEqual(made.mock.refused, []);
    const row = made.block("you").items.find(({ id }) => id === "mr-1");
    assert.equal(row.menu[0].title, "Поручить координатору: ревью");
    assert.equal(row.menu[0].icon, "message-plus");
    assert.deepEqual(row.menu[0].action, {
      messageCoordinator: {
        project: "Pdemo",
        draft: coordinatorDraft(mr(1).web_url, { text: row.menu[0].action.messageCoordinator.draft.split("\n")[1] }),
      },
    });
    await made.mock.close();
  }

  const noOpen = ["projects.read", "sessions.read", "agents.start", "exec", "network"];
  const second = await setup({ origins, mock: { granted: noOpen } });
  await second.app.refreshAll();
  assert.deepEqual(second.mock.refused, []);
  const fallback = second.block("you").items.find(({ id }) => id === "mr-1");
  assert.equal(fallback.menu[0].title, DRAFT);
  assert.equal(fallback.menu[0].action.newAgent.project, "Pdemo");
  await second.mock.close();

  const base = { schema: 1, blocks: [{ id: "b", type: "rows", items: [{ title: "x", action: { messageCoordinator: { project: "Pdemo", draft: "текст" } } }] }] };
  assert.deepEqual(checkPanel(base, new Set(["sessions.open"])), []);
  assert.ok(checkPanel(base, new Set(["agents.start"])).length > 0);
  const emptyDraft = { schema: 1, blocks: [{ id: "b", type: "rows", items: [{ title: "x", action: { messageCoordinator: { project: "Pdemo", draft: "  " } } }] }] };
  assert.ok(checkPanel(emptyDraft, new Set(["sessions.open"])).length > 0);
});

test("ограничение 64 КБ соблюдается и при большом числе MR с черновиками messageCoordinator", async () => {
  const many = (from, count) => Array.from({ length: count }, (_, i) => mr(from + i, { title: `Задача с длинным описанием ${i}` }));
  const granted = ["projects.read", "sessions.read", "sessions.open", "agents.start", "exec", "network"];
  const { app, mock, block } = await setup({
    gitlab: fakeGitlab({ reviews: many(1, 70), own: many(1000, 70) }),
    origins: { demo: "git@gitlab.example:team/app.git" },
    mock: { granted },
  });
  await app.refreshAll();
  assert.deepEqual(mock.refused, []);
  assert.ok(Buffer.byteLength(JSON.stringify(mock.panels.at(-1))) <= 64 * 1024);
  assert.ok(Buffer.byteLength(JSON.stringify(mock.sidePanels.at(-1))) <= 64 * 1024);
  assert.equal(block("you").title, "Ваш ход (140)");
  assert.match(block("lost").text, /^Не поместилось в меню: /);
  await mock.close();
});

test("panel.json проходит проверку файла панели без badge", async () => {
  const panel = JSON.parse(await readFile(new URL("../panel.json", import.meta.url), "utf8"));
  assert.deepEqual(checkPanel(panel, ALL, { panelFile: true }), []);
});

test("панель до загрузки проходит проверку", () => {
  const source = { data: null, error: null, okAt: null };
  const { sidebar, sidePanel } = renderPanels({ sessions: source, projects: source, gitlab: source, github: source, canOpen: true, now: START });
  assert.deepEqual([checkPanel(sidebar, ALL), checkPanel(sidePanel, ALL)], [[], []]);
});

test("короткие причины и настройки", () => {
  assert.equal(shortReason(Object.assign(new Error("x"), { code: "ENOENT", command: "glab" })), "программа glab не найдена");
  assert.equal(shortReason(new Error("glab: 502 Bad Gateway (HTTP 502)")), "сервер ответил ошибкой 502");
  assert.equal(shortReason(new Error('Get "https://git.example/api/v4/user": dial tcp: lookup git.example: i/o timeout.')), "нет сети");
  assert.equal(shortReason(new Error("dial tcp 192.0.2.1:443: i/o timeout")), "сервер не ответил вовремя");
  assert.equal(shortReason(new Error("error connecting to api.github.com check your internet connection or https://githubstatus.com")), "нет сети");
  assert.deepEqual(readPreferences({ gitlabHost: "https://git.example/", gitlabMinutes: "2", github: false }), { gitlabHost: "git.example", gitlabMinutes: 2, github: false, checkoutFolders: [join(homedir(), "projects")], remoteFolder: "", defaultMachine: "" });
  assert.deepEqual(readPreferences({ gitlabHost: "--evil x", gitlabMinutes: "0" }), { gitlabHost: "gitlab.com", gitlabMinutes: 1.5, github: true, checkoutFolders: [join(homedir(), "projects")], remoteFolder: "", defaultMachine: "" });
  assert.deepEqual(readPreferences({ checkoutFolders: " ~/code/ , /srv/git,code, /srv/git" }).checkoutFolders, [join(homedir(), "code"), "/srv/git"]);
});

test("разовый сетевой сбой повторяется, отказ во входе нет", async () => {
  const failing = (message, times) => {
    const job = async () => {
      if (++job.calls <= times) throw new Error(message);
      return "ok";
    };
    job.calls = 0;
    return job;
  };
  assert.equal(await retryNetwork(failing("dial tcp: lookup gitlab.example: i/o timeout", 1), 1), "ok");
  await assert.rejects(retryNetwork(failing("dial tcp: lookup gitlab.example: i/o timeout", 2), 1));
  assert.equal(await retryNetwork(failing("error connecting to api.github.com check your internet connection or https://githubstatus.com", 1), 1), "ok");
  const denied = failing("glab: 401 Unauthorized (HTTP 401)", 1);
  await assert.rejects(retryNetwork(denied, 1));
  assert.equal(denied.calls, 1);
});

/** Waits for the panel that the tap leads to: no poll runs meanwhile. */
async function shown(mock, done) {
  for (let i = 0; i < 100 && !done(); i++) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(done(), "the panel did not change");
  assert.deepEqual(mock.refused, []);
}

test("скрытие из меню: сразу, в обоих списках, через перезапуск, с возвратом вручную и по изменению", async () => {
  const dir = await mkdtemp(join(dataRoot, "hide-"));
  const gitlab = fakeGitlab({ reviews: [mr(1), mr(2), mr(3)] });
  const start = async () => {
    const made = await setup({ gitlab, dir, mock: { sessions: [] }, githubApi: async (path) => (path === "user" ? { login: "me" } : []) });
    const following = made.ghostex.follow((event) => made.app.onEvent(event)).catch(() => {});
    await made.app.refreshAll();
    return { ...made, stop: async () => (await made.mock.close(), following) };
  };
  const ids = (block) => block?.items.map(({ id }) => id);
  let { app, mock, block, stop } = await start();
  const reads = gitlab.calls.length;
  mock.tap("top-mr-1", "Скрыть совсем");
  await shown(mock, () => block("hidden")?.items.length === 1);
  mock.tap("mr-2", "Скрыть до изменений", "sidePanel");
  await shown(mock, () => block("hidden").items.length === 2 && mock.sidePanels.at(-1).blocks.some(({ id, items }) => id === "hidden" && items.length === 2));
  assert.equal(gitlab.calls.length, reads);
  assert.deepEqual([block("hidden").title, block("hidden").folded], ["Скрытые (2)", true]);
  assert.deepEqual([block("you").title, ids(block("you")), block("top").title, ids(block("top"))], ["Ваш ход (1)", ["mr-3"], "Ваш ход (1)", ["top-mr-3"]]);
  assert.deepEqual(mock.panels.at(-1).badge, { count: 1, tone: "attention" });
  assert.deepEqual(block("hidden").items.map(({ subtitle, menu }) => [subtitle, menu.map(({ title }) => title)]), [
    ["app!1 · И. Примеров · скрыт совсем · Ревью · 4 ч", ["Вернуть"]],
    ["app!2 · И. Примеров · скрыт до изменений · Ревью · 4 ч", ["Вернуть"]],
  ]);
  await stop();

  ({ app, mock, block, stop } = await start());
  assert.deepEqual(ids(block("hidden")), ["mr-1", "mr-2"]);
  // A label moves updated_at only; then the author writes to both, and one of them was hidden for good.
  gitlab.reviews = [mr(1, { user_notes_count: 1 }), mr(2, { updated_at: "2026-01-10T11:00:00Z" }), mr(3)];
  await app.refreshAll();
  assert.deepEqual(ids(block("hidden")), ["mr-2", "mr-1"]);
  const answer = [{ notes: [{ author: { id: 2 }, created_at: "2026-01-10T11:30:00Z", body: "текст", system: false }] }];
  gitlab.discussions = { 1: answer, 2: answer };
  gitlab.reviews = [mr(1, { user_notes_count: 2 }), mr(2, { user_notes_count: 2 }), mr(3)];
  // A failed read returns and forgets nothing.
  gitlab.broken = "glab: 502 Bad Gateway (HTTP 502)";
  await app.refreshAll();
  assert.deepEqual(ids(block("hidden")), ["mr-2", "mr-1"]);
  gitlab.broken = null;
  await app.refreshAll();
  assert.deepEqual([ids(block("hidden")), ids(block("you"))], [["mr-1"], ["mr-2", "mr-3"]]);
  mock.tap("mr-1", "Вернуть");
  await shown(mock, () => !block("hidden"));
  assert.equal(block("you").title, "Ваш ход (3)");
  assert.deepEqual(mock.panels.at(-1).badge, { count: 3, tone: "attention" });
  await stop();
});

test("автор ревью коротко: инициал и фамилия, логин GitHub, логин вместо странного имени", () => {
  const short = (author, authorLogin = "login", github = false) => shortAuthor({ author, authorLogin, github });
  assert.deepEqual(
    [short("Иван Примеров"), short("ivan примеров"), short("Анна-Мария Пример-Тестова"), short("Пётр Петрович Образцов"), short("I. Example")],
    ["И. Примеров", "I. примеров", "А. Пример-Тестова", "П. Образцов", "I. Example"],
  );
  assert.deepEqual([short("Примеров"), short("Ivan Example (bot)"), short("x2 test"), short(""), short("", ""), short("octo", "", true)], ["login", "login", "login", "login", "", "octo"]);
});
