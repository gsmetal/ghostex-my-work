// Creating a project for an MR, with a fake `ghostex` and git repositories in a temporary folder.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFile, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { createApp } from "../src/app.mjs";
import { createCheckouts } from "../src/checkouts.mjs";
import { createCoordinator, createGhostex, startSession, startThread } from "../src/ghostex.mjs";
import { createHanded } from "../src/handed.mjs";
import { createHidden } from "../src/hidden.mjs";
import { SESSIONS, startMock } from "./mock-ghostex.mjs";

const MINUTE = 60_000;
const root = await mkdtemp(join(tmpdir(), "my-work-start-"));
after(() => rm(root, { recursive: true }));

// Only these two programs can be found at all: the real ghostex is out of reach.
const bin = join(root, "bin");
await mkdir(bin);
await symlink(execFileSync("/bin/sh", ["-c", "command -v git"], { encoding: "utf8" }).trim(), join(bin, "git"));
await writeFile(join(bin, "ghostex"), `#!${process.execPath}
const { appendFileSync } = require("node:fs");
const args = process.argv.slice(2);
appendFileSync(process.env.FAKE_DIR + "/calls", JSON.stringify(args) + "\\n");
const mode = process.env.FAKE_MODE;
// Like the real one: with --json a refusal goes to stdout.
const fail = (text) => { args.includes("--json") ? console.log(JSON.stringify({ error: text, ok: false }, null, 2)) : console.error(text); process.exit(1); };
const answer = (value, after = 0) => setTimeout(() => console.log(JSON.stringify({ ok: true, ...value })), after);
const made = { projectId: "Pnew", sessionId: "Gboss2" };
const thread = { globalRef: "S0n:Pdemo:Gnew", projectId: "Pdemo", sessionId: "Gnew", title: "x" };
const commands = {
  "coordinator create": () => {
    if (mode === "hangs") return setTimeout(() => {}, 60_000);
    if (mode === "refused") fail("gxserver: no agent is configured");
    if (mode === "asleep") fail("Created coordinator S0n:Pnew:Gboss2, but its agent did not start: x. Open it in Ghostex to retry; do not create another.");
    answer({ roleError: mode === "silent" ? "x" : undefined, firstMessage: "queued", session: made }, 100);
  },
  "coordinator list": () => answer({ coordinators: mode === "gone" ? [] : [
    { globalRef: "S0n:Pdemo:Gside", projectId: "Pdemo", sessionId: "Gside", lifecycleState: "running", isMainCoordinator: false },
    { globalRef: "S0n:Pdemo:Gboss", projectId: "Pdemo", sessionId: "Gboss", lifecycleState: "sleeping", isMainCoordinator: true },
  ] }),
  "coordinator start-thread": () => {
    if (mode === "hangs") return setTimeout(() => {}, 60_000);
    if (mode === "refused") fail("No thread started: every Codex account with a reading is at or over the 80% weekly cap.");
    if (mode === "rules") fail("Read ghostex coordinator panel show before starting work. Pass its --revision and --rule <number|default>.");
    if (mode === "asleep") fail("Started thread S0n:Pdemo:Gnew, but its agent did not start: x. Check ghostex coordinator status; do not start another.");
    if (mode === "undelivered") fail("Created thread S0n:Pdemo:Gnew, but its brief could not be delivered, also after one retry: x");
    answer({ status: mode === "slow" ? "pending" : "started", thread }, 100);
  },
  "settings get": () => (mode === "nodefault" ? fail("x") : answer({ key: args[2], current: mode === "codex" ? "codex" : "" })),
  "agents types": () => answer({ agents: ["antigravity", "claude", "codex"].map((agentId) => ({ agentId, name: agentId })) }),
  "agents create": () => {
    if (args.includes("--task")) fail("Cannot identify the caller.");
    if (mode === "hangs") return setTimeout(() => {}, 60_000);
    if (mode === "refused") fail("No project has this id.");
    if (mode === "asleep") fail("Created session S0n:Pdemo:Gnew, but its agent did not start: x.");
    answer({ status: "created", globalRef: thread.globalRef, session: thread }, 100);
  },
  "agents send": () => {
    if (!args.includes("--as-user")) fail("Cannot identify the caller.");
    if (mode === "unsent") fail("The agent is not ready.");
    if (mode === "uncertain") fail("Message delivery failed or is uncertain: x Inspect chat and queue before retrying.");
    answer({ status: "delivered" }, 100);
  },
  "link add": () => (mode === "unlinked" ? fail("x") : answer({})),
  "notify --title": () => (mode === "mute" ? fail("x") : answer({})),
};
(commands[args.slice(0, 2).join(" ")] ?? (() => fail("unexpected call")))();
`, { mode: 0o755 });
process.env.PATH = bin;

const REMOTES = join(root, "remotes");
const gitConfig = join(root, "gitconfig");
await writeFile(gitConfig, `[user]\n name = x\n email = x@example.invalid\n[init]\n defaultBranch = main\n[url "file://${REMOTES}/"]\n insteadOf = https://gitlab.example/\n[url "ssh://git@ssh.example/"]\n insteadOf = https://ssh.example/\n`);
Object.assign(process.env, { GIT_CONFIG_GLOBAL: gitConfig, GIT_CONFIG_NOSYSTEM: "1" });
const git = (...args) => execFileSync("git", args, { encoding: "utf8", stdio: "pipe" }).trim();

git("init", "-q", "--bare", join(REMOTES, "team/app.git"));
const seed = join(root, "seed");
git("init", "-q", seed);
git("-C", seed, "commit", "-q", "--allow-empty", "-m", "first");
git("-C", seed, "push", "-q", join(REMOTES, "team/app.git"), "main");

const url = (repo, id = 1) => `https://gitlab.example/${repo}/-/merge_requests/${id}`;
const local = createCheckouts({ protocols: "https:file" });

/** A folder with checkouts: name -> the remote of each. */
async function folderWith(checkouts = {}) {
  const folder = await mkdtemp(join(root, "projects-"));
  for (const [name, remote] of Object.entries(checkouts)) {
    git("init", "-q", join(folder, name));
    if (remote) git("-C", join(folder, name), "remote", "add", "origin", remote);
  }
  return folder;
}

test("копия находится по git remote, а не по названию, основная раньше worktree", async () => {
  const folder = await folderWith({ app: "git@gitlab.example:other/app.git", "renamed-app": "git@gitlab.example:Team/App.git", plain: "" });
  git("-C", join(folder, "renamed-app"), "commit", "-q", "--allow-empty", "-m", "first");
  git("-C", join(folder, "renamed-app"), "worktree", "add", "-q", join(folder, "app-review-5"));
  await mkdir(join(folder, "empty"));
  const second = await folderWith({ app: "https://gitlab.example/team/app.git" });
  assert.equal(await local.find(url("team/app"), [folder]), join(folder, "renamed-app"));
  assert.equal(await local.find(url("team/app"), ["/nonexistent", folder, second]), join(second, "app"));
  assert.equal(await local.find(url("team/lost"), [folder, second]), null);
  // Only a worktree here: better than a second copy.
  const third = await mkdtemp(join(root, "projects-"));
  git("-C", join(folder, "renamed-app"), "worktree", "add", "-q", join(third, "app-tree"));
  assert.equal(await local.find(url("team/app"), [third]), join(third, "app-tree"));
});

test("копии нет: клон под именем репозитория, остальное в папке не тронуто", async () => {
  const folder = await folderWith({ other: "git@gitlab.example:team/other.git" });
  const path = await local.provide(url("team/app"), [folder]);
  assert.equal(path, join(folder, "app"));
  assert.equal(git("-C", path, "config", "--get", "remote.origin.url"), "https://gitlab.example/team/app.git");
  assert.equal(git("-C", path, "log", "--format=%s"), "first");
  assert.deepEqual((await readdir(folder)).sort(), ["app", "other"]);
  // The next time it is simply found.
  assert.equal(await local.provide(url("team/app", 2), [folder]), path);
});

test("папка с именем репозитория занята другим: остановка без изменений", async () => {
  const folder = await folderWith({ app: "git@gitlab.example:other/app.git" });
  await writeFile(join(folder, "app", "note.txt"), "моё");
  await assert.rejects(local.provide(url("team/app"), [folder]), (error) => /^Папка занята: .*\/app$/.test(error.title) && /не этот репозиторий/.test(error.message));
  assert.equal(await readFile(join(folder, "app", "note.txt"), "utf8"), "моё");
  assert.deepEqual(await readdir(folder), ["app"]);
  const empty = await mkdtemp(join(root, "projects-"));
  await mkdir(join(empty, "app"));
  await assert.rejects(local.provide(url("team/app"), [empty]), /не этот репозиторий/);
  assert.deepEqual(await readdir(empty), ["app"]);
});

test("клон не удался: в папке ничего не остаётся, ssh и файлы git не разрешены", async () => {
  const folder = await folderWith({ other: "git@gitlab.example:team/other.git" });
  const left = async (checkouts, address, title) => {
    await assert.rejects(checkouts.provide(address, [folder]), (error) => error.title === title && /[а-я]/.test(error.message));
    assert.deepEqual(await readdir(folder), ["other"]);
  };
  await left(local, url("team/lost"), "Не удалось клонировать lost");
  await left(createCheckouts({ protocols: "https:file", timeout: 1 }), url("team/app"), "Не удалось клонировать app");
  await left(createCheckouts(), url("team/app"), "Не удалось клонировать app");
  await left(createCheckouts(), "https://ssh.example/team/app/-/merge_requests/1", "Не удалось клонировать app");
  await assert.rejects(local.provide(url("team/app"), [join(folder, "none")]), /Клонировать некуда/);
});

const mr = (id, repo = "team/app") => ({
  id, iid: id, project_id: 7, title: `Пример ${id}`, web_url: url(repo, id), references: { full: `${repo}!${id}` }, author: { id: 2, name: "Иван Примеров", username: "iprimerov" }, draft: false, sha: `sha${id}`,
  user_notes_count: 0, detailed_merge_status: "need_rebase", updated_at: "2026-01-10T08:00:00Z",
});

/** The app with one review and two own MRs of a repository, without a project or (`project`) with one that has a `coordinator`. */
async function setup(folder, { mode = "", own = [mr(2), mr(3)], checkouts = local, dir, project = false, coordinator = true, granted } = {}) {
  dir ??= await mkdtemp(join(root, "app-"));
  Object.assign(process.env, { FAKE_DIR: dir, FAKE_MODE: mode });
  await appendFile(join(dir, "calls"), "");
  const calls = async (name = "") => (await readFile(join(dir, "calls"), "utf8")).trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)).filter((args) => args.join(" ").startsWith(name));
  const clock = { now: Date.parse("2026-01-10T12:00:00Z") };
  const mock = await startMock({ preferences: { checkoutFolders: folder }, granted, ...(!coordinator && { sessions: SESSIONS.filter(({ role }) => role !== "coordinator") }), ...(project && { projects: [{ projectId: "Pdemo", title: "app", path: join(folder, "app") }] }) });
  const ghostex = createGhostex({ url: mock.url, token: "mock-token" });
  const made = async (name) => (await calls(name)).length > 0 && mode !== "refused";
  // What the test changes later: the links of sessions, the own MRs, and what the new sessions do.
  const world = { links: {}, own, alive: true, now: { activity: "working" } };
  const created = async () => [
    ...(await made("coordinator create") ? [{ ...SESSIONS[2], session: "Pnew:Gboss2", projectId: "Pnew", sessionId: "Gboss2", title: "Координатор app", ...world.now }] : []),
    ...(await made("coordinator start-thread") ? [{ ...SESSIONS[1], session: "Pdemo:Gnew", sessionId: "Gnew", title: "Ребейз MR app!2", ...world.now }] : []),
    ...(await made("agents create") ? [{ ...SESSIONS[1], role: "session", coordinator: null, session: "Pdemo:Gnew", sessionId: "Gnew", title: "Ребейз MR app!2", ...world.now }] : []),
  ];
  const logged = [];
  const app = createApp({
    ghostex: {
      ...ghostex,
      sessions: async () => [...(await ghostex.sessions()), ...(world.alive ? await created() : [])],
      projects: async () => [...(await ghostex.projects()), ...((await made("coordinator create")) ? [{ projectId: "Pnew", title: "app", path: join(folder, "app") }] : [])],
    },
    makeGitlab: () => ({ refresh: async () => ({ data: { reviews: [view(mr(1), { approvedByMe: false, myLastAt: 0, theirLastAt: 0, othersAt: 0 })], own: world.own.map((raw) => view(raw, { open: 0, toAnswer: 0, othersAt: 0 })) } }) }),
    github: { refresh: async () => ({ data: { pulls: [] } }) },
    log: Object.assign((line) => logged.push(line), { change: () => {} }),
    readLinks: async (ref) => ({ links: { items: world.links[ref] ?? [] } }),
    hidden: createHidden({ dir }),
    handed: createHanded({ dir, now: () => clock.now }),
    checkouts,
    questionsOf: async () => new Map(),
    readMachines: async () => ({ machines: [], network: null }),
    now: () => clock.now,
    hold: 250,
  });
  const following = ghostex.follow((event) => app.onEvent(event)).catch(() => {});
  await app.refreshAll();
  const rows = (id = "you") => mock.sidePanels.at(-1).blocks.find((block) => block.id === id)?.items ?? [];
  const row = (id) => mock.panels.at(-1).blocks.flatMap(({ items = [] }) => items).find((item) => item.id === id);
  const until = async (done) => {
    for (let i = 0; i < 500 && !(await done()); i++) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.ok(await done(), "the panel did not change");
    assert.deepEqual(mock.refused, []);
  };
  const later = async (ms) => (clock.now += ms, await app.publish());
  return { app, dir, world, mock, clock, calls, logged, rows, row, until, later, close: async () => (app.stop(), await mock.close(), following) };
}

const view = (raw, summary) => ({
  id: raw.id, ref: raw.references.full, title: raw.title, url: raw.web_url, author: raw.author.name, draft: false, sha: raw.sha, has_conflicts: false,
  detailed_merge_status: raw.detailed_merge_status, updatedAt: raw.updated_at, summary,
});
const titles = (item) => item.menu.map(({ title }) => title).filter((title) => !/^Скрыть/.test(title));

const REBASE = "Создать проект и сделать ребейз";
const THREAD = "Запустить у координатора: ребейз";
const CHAT = "Сделать ребейз";
const DRAFT = "Новый чат с черновиком: ребейз (не с телефона)";
const COORDINATOR = "Поручить координатору: ребейз";
const value = (args, name) => args[args.indexOf(name) + 1];
const block = ({ mock }, id) => mock.panels.at(-1).blocks.find((item) => item.id === id);

test("щелчок один раз создаёт проект и координатора, который сразу получает задачу, у MR отметка, а не связь", async () => {
  const folder = await folderWith({ app: "git@gitlab.example:team/app.git" });
  const { mock, calls, rows, row, until, later, logged, close } = await setup(folder);
  assert.deepEqual([titles(row("top-mr-2")), titles(row("mr-1"))], [[REBASE], ["Создать проект и запустить ревью"]]);
  mock.tap("top-mr-2", REBASE);
  mock.tap("mr-2", REBASE, "sidePanel");
  await until(() => row("mr-2").badge === "создаю проект");
  for (const id of ["mr-2", "top-mr-2"]) assert.deepEqual([row(id).badge, row(id).subtitle], ["создаю проект", "app!2 · создаю проект и координатора · Мой MR · 4 ч"]);
  // Another MR of the same repository waits for this project too.
  assert.deepEqual([titles(row("mr-2")), titles(row("mr-3")), titles(row("mr-1"))], [[], [], []]);
  await until(() => row("mr-2").badge === "запущено" && titles(row("mr-3"))[0] === THREAD);
  // For a while the click opens the new chat: an extension may not open it by itself.
  for (const id of ["mr-2", "top-mr-2"]) assert.deepEqual([row(id).subtitle, row(id).action, titles(row(id))], ["app!2 · задача отправлена координатору · Мой MR · 4 ч", { focusSession: "Pnew:Gboss2" }, ["Открыть в GitLab", "Открыть координатора"]]);
  await later(4 * MINUTE);
  for (const id of ["mr-2", "top-mr-2"]) {
    assert.deepEqual([row(id).badge, row(id).subtitle, row(id).action], ["ребейз", "app!2 · у координатора · Мой MR · 4 ч", { openUrl: url("team/app", 2) }]);
    assert.deepEqual(titles(row(id)), ["Запустить ещё одну сессию: ребейз", "Открыть координатора"]);
  }
  assert.equal(row("mr-3").subtitle, "app!3 · Мой MR · 4 ч · сессии нет");
  assert.ok(rows().every(({ session }) => !session));
  const [create, ...more] = await calls("coordinator");
  assert.deepEqual(more, []);
  assert.deepEqual([create[1], value(create, "--path"), value(create, "--title"), value(create, "--goal")], ["create", join(folder, "app"), "Координатор app", `Сделать ребейз: ${url("team/app", 2)}`]);
  assert.ok(create.includes("--start"));
  assert.match(value(create, "--task"), new RegExp(`^MR: ${url("team/app", 2)}\nЭто мой MR, состояние: ребейз\\..*Не мержи, не аппрувь и ничего не публикуй`));
  assert.ok(value(create, "--task").endsWith(`свяжи с ним: ghostex link add ${url("team/app", 2)} --session <сессия>. Себя с ним не связывай.`));
  await until(async () => (await calls("notify")).length === 1);
  assert.deepEqual(await calls("notify"), [["notify", "--title", "Координатор запущен", "--body", "app!2: ребейз", "--session-id", "Pnew:Gboss2", "--json"]]);
  assert.deepEqual(logged, ["Создание проекта: mr-2: начато", "Создание проекта: mr-2: щелчок пропущен, уже выполняется", "Создание проекта: mr-2: задача отправлена координатору, сессия Pnew:Gboss2"]);
  await close();
});

test("пропущенный щелчок пишет причину в журнал и ничего не создаёт", async () => {
  const folder = await folderWith({ app: "git@gitlab.example:team/app.git" });
  const { app, world, calls, row, until, later, logged, mock, close } = await setup(folder);
  const press = (itemId, name = "start-project") => app.onEvent({ type: "panelAction", name, itemId });
  const last = () => logged.at(-1).replace(/^.*: /, "");
  await press("mr-99");
  assert.equal(last(), "щелчок пропущен, строка устарела, этого MR в списках нет");
  await press("mr-2", "start-thread");
  assert.equal(last(), "щелчок пропущен, у проекта нет координатора");
  mock.tap("mr-2", REBASE);
  await until(() => row("mr-2").badge === "создаю проект");
  await press("mr-3");
  assert.equal(last(), "щелчок пропущен, проект этого репозитория уже создаётся");
  await until(() => row("mr-2").badge === "запущено");
  await press("mr-2");
  assert.equal(last(), "щелчок пропущен, только что запускали");
  await later(4 * MINUTE);
  await press("mr-2");
  assert.equal(last(), "щелчок пропущен, задача уже у координатора");
  await press("mr-3");
  assert.equal(last(), "щелчок пропущен, проект уже есть");
  world.links["Pdemo:Gidle"] = [{ kind: "pullRequest", url: url("team/app", 3) }];
  await app.refreshLinks();
  await press("mr-3");
  assert.equal(last(), "щелчок пропущен, у MR уже есть сессия");
  assert.equal((await calls("coordinator create")).length, 1);
  await close();
});

test("копии нет: щелчок клонирует и продолжает", async () => {
  const folder = await folderWith();
  const { mock, calls, row, until, close } = await setup(folder);
  mock.tap("mr-1", "Создать проект и запустить ревью");
  await until(() => row("mr-1").badge === "запущено");
  assert.deepEqual(await readdir(folder), ["app"]);
  const [create] = await calls("coordinator create");
  assert.equal(value(create, "--path"), join(folder, "app"));
  assert.match(value(create, "--task"), /Сделай ревью этого MR, состояние: новое\..*Без моего явного ответа в MR ничего не публикуй, не аппрувь и не мержи/);
  await close();
});

test("ошибка видна под MR в обоих списках, уходит со временем и после удачного повтора", async () => {
  const folder = await folderWith({ app: "git@gitlab.example:other/app.git" });
  const { mock, calls, row, until, later, close } = await setup(folder);
  mock.tap("mr-2", REBASE);
  await until(() => row("mr-2-failed"));
  assert.match(row("mr-2-failed").title, /^Папка занята: /);
  assert.equal(row("top-mr-2-failed").title, row("mr-2-failed").title);
  // No session exists, so there is nothing to attach a notification to.
  assert.deepEqual([row("mr-2").badge, titles(row("mr-2")), await calls()], ["ребейз", [REBASE], []]);
  await later(11 * MINUTE);
  assert.equal(row("mr-2-failed"), undefined);
  mock.tap("mr-2", REBASE);
  await until(() => row("mr-2-failed"));
  await rm(join(folder, "app"), { recursive: true });
  mock.tap("mr-2", REBASE);
  await until(() => row("mr-2").badge === "запущено");
  assert.equal(row("mr-2-failed"), undefined);
  await close();
});

test("MR вне первых пяти строк виден над проектами, пока идёт запуск и после него", async () => {
  const folder = await folderWith({ app: "git@gitlab.example:other/app.git" });
  const own = Array.from({ length: 8 }, (_, i) => mr(i + 2));
  const made = await setup(folder, { own });
  const { mock, row, until, later, close } = made;
  const shown = () => block(made, "top").items.map(({ id }) => id);
  assert.deepEqual([shown(), block(made, "top").title], [["top-mr-2", "top-mr-3", "top-mr-4", "top-mr-5", "top-rest"], "Ваш ход (9)"]);
  mock.tap("mr-8", REBASE);
  await until(() => row("top-mr-8")?.badge === "создаю проект");
  assert.deepEqual([shown(), row("top-rest").title, block(made, "top").title], [["top-mr-8", "top-mr-2", "top-mr-3", "top-mr-4", "top-mr-5", "top-rest"], "Ещё 4", "Ваш ход (9)"]);
  await until(() => row("top-mr-8-failed"));
  assert.deepEqual(shown().slice(0, 3), ["top-mr-8", "top-mr-8-failed", "top-mr-2"]);
  await later(11 * MINUTE);
  assert.deepEqual([row("top-mr-8"), row("top-rest").title], [undefined, "Ещё 5"]);
  await close();
});

test("координатор не создан, создан без агента или без задачи: причина по-русски", async () => {
  const folder = await folderWith({ app: "git@gitlab.example:team/app.git" });
  const press = async (mode) => {
    const made = await setup(folder, { mode });
    made.world.now = { activity: "idle" };
    made.mock.tap("mr-2", REBASE);
    await made.until(() => made.row("mr-2-failed") || made.row("unstarted-Gboss2"));
    return made;
  };
  const refused = await press("refused");
  assert.deepEqual([refused.row("mr-2-failed").title, refused.row("mr-2-failed").subtitle, titles(refused.row("mr-2"))], ["Координатор не создан", "Ghostex отказал: gxserver: no agent is configured", [REBASE]]);
  await refused.close();
  for (const [mode, reason, title] of [["asleep", "координатор создан, но агент не запустился", "Координатор создан, но агент не запустился"], ["silent", "координатор создан без задачи", "Координатор создан без задачи"]]) {
    const made = await press(mode);
    // It exists: one row among the questions above the projects opens it, and nothing offers to make another.
    assert.deepEqual(block(made, "waiting").items.at(-1), { id: "unstarted-Gboss2", icon: "alert-triangle", title: "Координатор app ждёт запуска", subtitle: `app!2 · ${reason}`, action: { focusSession: "Pnew:Gboss2" } });
    assert.equal(block(made, "waiting").title, "Ждут вашего ответа (2)");
    const why = mode === "silent" ? "**app!2: координатор создан без задачи**\n\nGhostex не передал ему первое сообщение, напишите задачу сами" : undefined;
    assert.equal(made.mock.panels.at(-1).blocks.find(({ id }) => id === "you-why")?.text, why);
    assert.deepEqual([made.row("mr-2-failed"), titles(made.row("mr-2")), made.row("s-Gboss2")], [undefined, ["Открыть в GitLab", "Открыть координатора"], undefined]);
    await made.until(async () => (await made.calls("notify")).length === 1);
    assert.equal(value((await made.calls("notify"))[0], "--title"), title);
    assert.equal((await made.calls("coordinator create")).length, 1);
    await made.close();
  }
});

test("координатор так и не начал: строка над проектами, пока он не заработает, не исчезнет или у MR не появится сессия", async () => {
  const folder = await folderWith({ app: "git@gitlab.example:team/app.git" });
  const made = await setup(folder);
  const { app, world, row, until, later, mock, close } = made;
  // Ghostex reports the time of creation until the agent first works.
  world.now = { activity: "idle", lastActiveAt: "2026-01-10T11:59:59Z" };
  mock.tap("mr-2", REBASE);
  await until(() => row("mr-2").badge === "запущено");
  assert.equal(row("unstarted-Gboss2"), undefined);
  await later(2 * MINUTE);
  assert.deepEqual([row("unstarted-Gboss2").title, row("unstarted-Gboss2").subtitle, row("unstarted-Gboss2").action], ["Координатор app ждёт запуска", "app!2 · агент ещё не начал, откройте чат", { focusSession: "Pnew:Gboss2" }]);
  assert.ok(mock.sidePanels.at(-1).blocks.find(({ id }) => id === "waiting").items.some(({ id }) => id === "unstarted-Gboss2"));
  const seen = async (now) => (world.now = now, await app.refreshSessions(), Boolean(row("unstarted-Gboss2")));
  assert.deepEqual([
    await seen({ activity: "idle", lifecycleState: "sleeping", lastActiveAt: "2026-01-10T11:59:59Z" }),
    await seen({ activity: "working", lastActiveAt: "2026-01-10T11:59:59Z" }),
    await seen({ activity: "idle", lastActiveAt: "2026-01-10T12:01:00Z" }),
    await seen({ activity: "idle", awaitingApproval: true, lastActiveAt: "2026-01-10T11:59:59Z" }),
    await seen({ activity: "idle", pendingQuestionCount: 1, lastActiveAt: "2026-01-10T11:59:59Z" }),
    await seen({ activity: "idle", lastActiveAt: "2026-01-10T11:59:59Z" }),
  ], [true, false, false, false, false, true]);
  world.alive = false;
  await app.refreshSessions();
  assert.equal(row("unstarted-Gboss2"), undefined);
  world.alive = true;
  world.links["Pdemo:Gidle"] = [{ kind: "pullRequest", url: url("team/app", 2) }];
  await app.refreshAll();
  assert.equal(row("unstarted-Gboss2"), undefined);
  await close();
});

test("ответа нет: панель просит проверить, а не повторять", async () => {
  Object.assign(process.env, { FAKE_DIR: await mkdtemp(join(root, "app-")), FAKE_MODE: "hangs" });
  await assert.rejects(createCoordinator({ folder: root, title: "т", goal: "ц", task: "з" }, 400), (error) => error.title === "Координатор не создан" && error.unsure && /Сначала проверьте, не появился ли координатор/.test(error.message));
  await assert.rejects(startThread({ coordinator: { ref: "S0n:Pdemo:Gboss", session: "Pdemo:Gboss" }, title: "т", work: "simple", task: "з" }, 400), (error) => error.title === "Сессия не запущена" && error.unsure && /Сначала проверьте, не появилась ли сессия/.test(error.message));
});

test("у проекта есть координатор: щелчок запускает у главного сессию с задачей и связывает её с MR", async () => {
  const folder = await folderWith({ app: "git@gitlab.example:team/app.git" });
  const { app, world, mock, calls, row, until, later, logged, close } = await setup(folder, { project: true });
  assert.deepEqual([titles(row("mr-1")), titles(row("top-mr-2"))], [["Запустить у координатора: ревью"], [THREAD]]);
  mock.tap("top-mr-2", THREAD);
  mock.tap("mr-2", THREAD, "sidePanel");
  await until(() => row("mr-2").badge === "запускаю");
  for (const id of ["mr-2", "top-mr-2"]) assert.equal(row(id).subtitle, "app!2 · запускаю сессию у координатора · Мой MR · 4 ч");
  // The other MRs of the project are not held up.
  assert.deepEqual([titles(row("mr-2")), titles(row("mr-3"))], [[], [THREAD]]);
  await until(() => row("top-mr-2").badge === "запущено");
  assert.deepEqual([row("top-mr-2").subtitle, row("top-mr-2").action], ["app!2 · сессия запущена · Мой MR · 4 ч", { focusSession: "Pdemo:Gnew" }]);
  assert.deepEqual([row("mr-2-Gnew").session, row("mr-2-Gnew").trailing], ["Pdemo:Gnew", "работает"]);
  const [list, start] = await calls("coordinator");
  assert.deepEqual([list, (await calls("coordinator")).length], [["coordinator", "list", "--project-id", "Pdemo", "--json"], 2]);
  assert.deepEqual([start[1], value(start, "--coordinator"), value(start, "--title"), value(start, "--work")], ["start-thread", "S0n:Pdemo:Gboss", "Ребейз MR app!2", "simple"]);
  assert.ok(!start.includes("--read-only") && !start.includes("--as-user"));
  assert.match(value(start, "--task"), new RegExp(`^MR: ${url("team/app", 2)}\nЭту работу запустил пользователь щелчком в расширении «Моя работа»,.*\nЭто мой MR, состояние: ребейз\\..*Не мержи`));
  assert.deepEqual(await calls("link add"), [["link", "add", url("team/app", 2), "--session", "Pdemo:Gnew", "--json"]]);
  await until(async () => (await calls("notify")).length === 1);
  assert.deepEqual((await calls("notify"))[0].slice(1, 7), ["--title", "Сессия запущена", "--body", "app!2: ребейз", "--session-id", "Pdemo:Gnew"]);
  assert.ok(logged.includes("Запуск у координатора: mr-2: щелчок пропущен, уже выполняется"));
  // Later it is an ordinary MR with a session, which is at work now.
  world.links["Pdemo:Gnew"] = [{ kind: "pullRequest", url: url("team/app", 2) }];
  await app.refreshLinks();
  await later(4 * MINUTE);
  assert.deepEqual([row("top-mr-2"), row("mr-2").badge, row("mr-2").action], [undefined, "ребейз", { focusSession: "Pdemo:Gnew" }]);
  mock.tap("mr-1", "Запустить у координатора: ревью");
  await until(async () => (await calls("coordinator start-thread")).length === 2);
  const review = (await calls("coordinator start-thread"))[1];
  assert.deepEqual([value(review, "--title"), value(review, "--work")], ["Ревью MR app!1", "focused"]);
  await until(() => row("mr-1").badge === "запущено");
  await close();
});

test("у проекта нет координатора: щелчок создаёт чат, сам отправляет ему задачу и связывает его с MR", async () => {
  const folder = await folderWith({ app: "git@gitlab.example:team/app.git" });
  const { mock, calls, row, until, later, logged, close } = await setup(folder, { project: true, coordinator: false });
  // Nothing of this start is left to the app that was tapped: the phone opens a chat without its draft.
  assert.deepEqual([titles(row("mr-1")), titles(row("top-mr-2"))], [["Запустить ревью", "Новый чат с черновиком: ревью (не с телефона)"], [CHAT, DRAFT]]);
  assert.deepEqual(row("top-mr-2").menu[0].action, { extension: "start-chat" });
  mock.tap("top-mr-2", CHAT);
  mock.tap("mr-2", CHAT, "sidePanel");
  await until(() => row("mr-2").badge === "запускаю");
  assert.deepEqual([row("mr-2").subtitle, titles(row("mr-2")), titles(row("mr-3"))], ["app!2 · запускаю сессию · Мой MR · 4 ч", [], [CHAT, DRAFT]]);
  await until(() => row("top-mr-2").badge === "запущено");
  assert.deepEqual([row("top-mr-2").subtitle, row("top-mr-2").action], ["app!2 · сессия запущена · Мой MR · 4 ч", { focusSession: "Pdemo:Gnew" }]);
  assert.deepEqual(await calls("agents create"), [["agents", "create", "claude", "--project-id", "Pdemo", "--title", "Ребейз MR app!2", "--json"]]);
  const [send, ...more] = await calls("agents send");
  assert.deepEqual([send.slice(0, 4), more], [["agents", "send", "--as-user", "S0n:Pdemo:Gnew"], []]);
  assert.match(send[4], new RegExp(`^MR: ${url("team/app", 2)}\nЭто мой MR, состояние: ребейз\\..*Не мержи, не аппрувь`));
  assert.deepEqual(await calls("link add"), [["link", "add", url("team/app", 2), "--session", "Pdemo:Gnew", "--json"]]);
  await until(async () => (await calls("notify")).length === 1);
  assert.deepEqual((await calls("notify"))[0].slice(1, 7), ["--title", "Сессия запущена", "--body", "app!2: ребейз", "--session-id", "Pdemo:Gnew"]);
  assert.deepEqual(logged, ["Запуск в новом чате: mr-2: начато", "Запуск в новом чате: mr-2: щелчок пропущен, уже выполняется", "Запуск в новом чате: mr-2: сессия запущена, сессия Pdemo:Gnew"]);
  await later(4 * MINUTE);
  assert.deepEqual([row("mr-2").badge, row("mr-2").action], ["ребейз", { focusSession: "Pdemo:Gnew" }]);
  await close();
});

test("чат не создан или остался без задачи: причина стоит под MR, второй такой же не предлагается", async () => {
  const folder = await folderWith({ app: "git@gitlab.example:team/app.git" });
  const press = async (mode) => {
    const made = await setup(folder, { project: true, coordinator: false, mode });
    made.mock.tap("mr-2", CHAT);
    await made.until(() => made.row("mr-2-failed"));
    const failed = made.row("mr-2-failed");
    assert.equal(made.row("top-mr-2-failed")?.title, failed.title);
    if (failed.action?.focusSession) await made.until(async () => (await made.calls("notify")).length === 1);
    const seen = [failed.title, failed.subtitle, failed.action?.focusSession, titles(made.row("mr-2")).includes(CHAT), (await made.calls("agents create")).length];
    if (mode === "unlinked") {
      await made.later(11 * MINUTE);
      assert.match(made.row("mr-2").subtitle, /^app!2 · сессия без связи с MR · /);
      assert.deepEqual(titles(made.row("mr-2")), ["Отдельный чат: сделать ребейз", DRAFT, "Открыть сессию"]);
    }
    await made.close();
    return seen;
  };
  const results = [];
  for (const mode of ["refused", "asleep", "unsent", "uncertain", "unlinked"]) results.push(await press(mode));
  assert.deepEqual(results, [
    ["Сессия не создана", "Ghostex отказал: No project has this id.", undefined, true, 1],
    ["Сессия создана, но агент не запустился", "Закройте её и запустите ещё раз", "Pdemo:Gnew", false, 1],
    ["Сессия создана, но задача не дошла", "Закройте её и запустите ещё раз. Ghostex отказал: The agent is not ready.", "Pdemo:Gnew", false, 1],
    ["Сессия создана, но задача могла не дойти", "Откройте её чат и проверьте", "Pdemo:Gnew", false, 1],
    ["Сессия запущена, но не связана с MR", "Откройте её чат, панель не увидит её у этого MR", "Pdemo:Gnew", false, 1],
  ]);
});

test("новый чат берёт агента по умолчанию из настроек Ghostex, без него Claude", async () => {
  const agents = [];
  for (const mode of ["codex", "", "nodefault"]) {
    Object.assign(process.env, { FAKE_DIR: await mkdtemp(join(root, "app-")), FAKE_MODE: mode });
    assert.deepEqual(await startSession({ projectId: "Pdemo", title: "т", task: "з" }), { session: "Pdemo:Gnew", problem: null });
    const calls = (await readFile(join(process.env.FAKE_DIR, "calls"), "utf8")).trim().split("\n").map((line) => JSON.parse(line));
    agents.push(calls.find(([, verb]) => verb === "create")[2]);
  }
  assert.deepEqual(agents, ["codex", "claude", "claude"]);
});

test("агент ещё загружается: это успех, вторую сессию панель не предлагает", async () => {
  const folder = await folderWith({ app: "git@gitlab.example:team/app.git" });
  const { world, mock, calls, row, until, logged, close } = await setup(folder, { project: true, mode: "slow" });
  world.now = { activity: "idle" };
  mock.tap("mr-2", THREAD);
  await until(() => row("mr-2").badge === "запущено");
  assert.match(row("mr-2").subtitle, /^app!2 · сессия создана, агент ещё загружается · /);
  assert.ok(titles(row("mr-2")).every((title) => !title.startsWith("Запустить")));
  assert.equal((await calls("coordinator start-thread")).length, 1);
  assert.equal(logged.at(-1), "Запуск у координатора: mr-2: сессия создана, агент ещё загружается, сессия Pdemo:Gnew");
  await close();
});

test("запуск у координатора не удался: причина по-русски, созданную сессию открывает щелчок", async () => {
  const folder = await folderWith({ app: "git@gitlab.example:team/app.git" });
  const press = async (mode) => {
    const made = await setup(folder, { project: true, mode });
    made.mock.tap("mr-2", THREAD);
    await made.until(() => made.row("mr-2-failed"));
    const failed = made.row("mr-2-failed");
    assert.deepEqual(made.row("top-mr-2-failed")?.title, failed.title);
    if (failed.action) await made.until(async () => (await made.calls("notify")).length === 1);
    const seen = [failed.title, failed.subtitle, failed.action?.focusSession, titles(made.row("mr-2")).some((title) => title === THREAD), (await made.calls("link add")).length];
    await made.close();
    return seen;
  };
  const results = [];
  for (const mode of ["refused", "gone", "rules", "asleep", "undelivered", "unlinked"]) results.push(await press(mode));
  assert.deepEqual(results, [
    ["Сессия не запущена", "У всех аккаунтов агента исчерпан лимит", undefined, true, 0],
    ["У проекта больше нет координатора", "Обновите панель, тогда в меню будет новый чат", undefined, true, 0],
    ["У координатора свои правила запуска", "Панель не может выбрать между ними, поручите работу ему самому", "Pdemo:Gboss", false, 0],
    ["Сессия создана, но агент не запустился", "Откройте её чат, чтобы запустить агента", "Pdemo:Gnew", false, 1],
    ["Сессия создана, но задача не дошла", "Откройте её чат и передайте задачу сами", "Pdemo:Gnew", false, 1],
    ["Сессия запущена, но не связана с MR", "Откройте её чат, панель не увидит её у этого MR", "Pdemo:Gnew", false, 1],
  ]);
});

test("связать не вышло: отметка не даёт запустить то же ещё раз как впервые", async () => {
  const folder = await folderWith({ app: "git@gitlab.example:team/app.git" });
  const { mock, row, until, later, close } = await setup(folder, { project: true, mode: "unlinked" });
  mock.tap("mr-2", THREAD);
  await until(() => row("mr-2-failed"));
  await later(11 * MINUTE);
  assert.match(row("mr-2").subtitle, /^app!2 · сессия без связи с MR · /);
  assert.deepEqual(titles(row("mr-2")), ["Запустить ещё одну сессию: ребейз", "Открыть сессию"]);
  await close();
});

test("уведомление не вышло: строка в журнале, запуск остаётся удачным", async () => {
  const folder = await folderWith({ app: "git@gitlab.example:team/app.git" });
  const { mock, row, until, logged, close } = await setup(folder, { project: true, mode: "mute" });
  mock.tap("mr-2", THREAD);
  await until(() => logged.some((line) => line.startsWith("Уведомление: ")));
  assert.equal(row("mr-2").badge, "запущено");
  await close();
});

test("без разрешения cli работа идёт через messageCoordinator, а без sessions.open — новым чатом с черновиком", async () => {
  const folder = await folderWith({ app: "git@gitlab.example:team/app.git" });
  for (const granted of [
    ["projects.read", "sessions.read", "sessions.open", "exec", "network"],
    ["projects.read", "sessions.read", "sessions.open", "agents.start", "exec", "network"],
  ]) {
    const { calls, row, mock, close } = await setup(folder, { project: true, granted });
    assert.deepEqual(mock.refused, []);
    assert.deepEqual([titles(row("mr-1")), titles(row("top-mr-2"))], [["Поручить координатору: ревью"], [COORDINATOR]]);
    const draft = row("top-mr-2").menu[0].action.messageCoordinator;
    assert.equal(draft.project, "Pdemo");
    assert.match(draft.draft, new RegExp(`^MR: ${url("team/app", 2)}\nЭто мой MR, состояние: ребейз\\..*Не мержи, не аппрувь`));
    assert.match(draft.draft, /Рабочую сессию свяжи с этим MR \(ghostex link add\), себя не связывай\.$/);
    assert.deepEqual(await calls(), []);
    await close();
  }
  const { calls, row, mock, close } = await setup(folder, { project: true, granted: ["projects.read", "sessions.read", "agents.start", "exec", "network"] });
  assert.deepEqual(mock.refused, []);
  assert.deepEqual([titles(row("mr-2")), row("mr-2").menu[0].action.newAgent.project], [[DRAFT], "Pdemo"]);
  assert.deepEqual(await calls(), []);
  await close();
});

test("отметка «у координатора» переживает перезапуск и уходит со связанной сессией, с координатором и с MR", async () => {
  const folder = await folderWith({ app: "git@gitlab.example:team/app.git" });
  const handed = async () => {
    const made = await setup(folder);
    made.mock.tap("mr-2", REBASE);
    await made.until(() => made.row("mr-2").badge === "запущено");
    await made.until(async () => (await made.calls("notify")).length === 1);
    return made;
  };
  const marked = ({ row }) => / · (у координатора|задача отправлена координатору) · /.test(row("mr-2")?.subtitle ?? "");
  const file = async ({ dir }) => Object.keys(JSON.parse(await readFile(join(dir, "handed.json"), "utf8")).handed);

  const first = await handed();
  assert.deepEqual(await file(first), [url("team/app", 2)]);
  assert.doesNotMatch(await readFile(join(first.dir, "handed.json"), "utf8"), /Пример/);
  await first.close();
  const again = await setup(folder, { dir: first.dir });
  assert.ok(marked(again));
  // A restart sends and creates nothing.
  assert.equal((await again.calls("coordinator")).length, 1);
  again.world.links["Pdemo:Gidle"] = [{ kind: "pullRequest", url: url("team/app", 2) }];
  await again.app.refreshLinks();
  assert.deepEqual([marked(again), again.row("mr-2").action, await file(again)], [false, { focusSession: "Pdemo:Gidle" }, []]);
  await again.close();

  const gone = await handed();
  gone.world.alive = false;
  await gone.app.refreshSessions();
  // A session just created may be listed a little later.
  assert.ok(marked(gone));
  gone.clock.now += 3 * MINUTE;
  await gone.app.refreshSessions();
  assert.deepEqual([marked(gone), await file(gone)], [false, []]);
  await gone.close();

  const merged = await handed();
  merged.clock.now += 3 * MINUTE;
  await merged.app.refreshAll();
  assert.ok(marked(merged));
  merged.world.own = [mr(3)];
  await merged.app.refreshGitlab();
  assert.deepEqual(await file(merged), []);
  await merged.close();
});

test("ссылки на координатора (thread и branch) не снимают «у координатора», не прячут unstarted и не привязывают его к MR", async () => {
  const folder = await folderWith({ app: "git@gitlab.example:team/app.git" });
  const made = await setup(folder);
  const { app, world, mock, row, until, later, close } = made;
  world.now = { activity: "idle", lastActiveAt: "2026-01-10T11:59:59Z" };
  mock.tap("mr-2", REBASE);
  await until(() => made.row("mr-2").badge === "запущено");
  await until(async () => (await made.calls("notify")).length === 1);
  await later(4 * MINUTE);
  assert.ok(row("unstarted-Gboss2"));

  world.links["Pnew:Gboss2"] = [
    { kind: "pullRequest", source: "thread", url: url("team/app", 2) },
    { kind: "pullRequest", source: "branch", url: url("team/app", 2) },
  ];
  await app.refreshLinks();
  assert.match(row("mr-2").subtitle, / · у координатора · /);
  assert.equal(row("mr-2-Gboss2"), undefined);
  assert.ok(row("unstarted-Gboss2"));
  assert.deepEqual(titles(row("mr-2")), ["Запустить ещё одну сессию: ребейз", "Открыть координатора"]);

  world.links["Pdemo:Gidle"] = [{ kind: "pullRequest", source: "user", url: url("team/app", 2) }];
  await app.refreshLinks();
  assert.doesNotMatch(row("mr-2").subtitle, / · у координатора · /);
  assert.equal(row("mr-2").action.focusSession, "Pdemo:Gidle");
  assert.equal(row("unstarted-Gboss2"), undefined);
  await close();
});
