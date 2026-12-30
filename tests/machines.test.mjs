// Sessions and starts on other computers, with a fake `ghostex` that keeps their projects in a file.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { createApp, readPreferences } from "../src/app.mjs";
import { createGhostex } from "../src/ghostex.mjs";
import { createHanded } from "../src/handed.mjs";
import { createHidden } from "../src/hidden.mjs";
import { cloneUrl, createMachines, folderFor, hostFor, machineIdOf, placeFor, projectTask, settingFor, targetOf } from "../src/machines.mjs";
import { startMock } from "./mock-ghostex.mjs";

const MINUTE = 60_000;
const START = Date.parse("2026-01-10T12:00:00Z");
const root = await mkdtemp(join(tmpdir(), "my-work-machines-"));
after(() => rm(root, { recursive: true }));

// Longer than a row and than what the panel used to keep of it.
const REFUSAL = `Not started. SOME_SETTING of *that* computer forbids it: ${"one more reason, ".repeat(20)}and \`the last word\`.`;

// The only program that can be found: the real ghostex is out of reach.
const bin = join(root, "bin");
await mkdir(bin);
await writeFile(join(bin, "ghostex"), `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
const dir = process.env.FAKE_DIR;
fs.appendFileSync(dir + "/calls", JSON.stringify(args) + "\\n");
const world = JSON.parse(fs.readFileSync(dir + "/world.json", "utf8"));
// Like the real one: with --json a refusal goes to stdout.
const fail = (text) => { args.includes("--json") ? console.log(JSON.stringify({ error: text, ok: false }, null, 2)) : console.error(text); process.exit(1); };
const NO_CALLER = "Cannot identify the caller. Run inside a Ghostex agent session with GHOSTEX_SESSION_TOKEN set (an inherited variable like ZMX_SESSION alone is not proof of that session).";
const REFUSAL = ${JSON.stringify(REFUSAL)};
const answer = (value) => console.log(JSON.stringify({ ok: true, ...value }));
const value = (name) => args[args.indexOf(name) + 1];
if (args[0].startsWith("ghostex://")) process.exit(0);
const id = value("--computer");
const name = args.slice(0, 2).join(" ");
if (args[0] === "computers") {
  if (world.broken) fail("x");
  answer({ thisComputer: { name: "ноутбук", serverId: "S0n" }, computers: world.computers });
} else if (args[0] === "sessions") {
  if (world.down === id) fail("That computer isn't connected to this one.");
  answer(world.inventory[id]);
} else if (name === "coordinator create") {
  if (world.mode === "refused") fail("No agent is configured.");
  if (args.includes("--path")) fail("Agents can't use /api/addProjectPath on another computer.");
  const there = world.inventory[id];
  const project = { projectId: value("--project-id") };
  const session = { projectId: project.projectId, sessionId: "Gboss2", title: value("--title"), agentId: "claude", coordinatorRole: "coordinator", activity: "working", lifecycleState: "running", lastActiveAt: "2026-01-10T12:00:01Z" };
  there.sessions.push(session);
  fs.writeFileSync(dir + "/world.json", JSON.stringify(world));
  if (world.mode === "asleep") fail("Created coordinator " + id + ":" + project.projectId + ":Gboss2, but its agent did not start: x. Open it in Ghostex to retry; do not create another.");
  answer({ globalRef: id + ":" + project.projectId + ":Gboss2", firstMessage: "queued", session });
} else if (name === "agents types") {
  answer({ agents: (world.agents ?? ["codex", "claude"]).map((agentId) => ({ agentId, name: agentId })) });
} else if (name === "agents create") {
  // The task gets the sender's name, and the extension's server is not a session.
  if (args.includes("--task") || args.includes("--body-file")) fail(NO_CALLER);
  if (world.mode === "refused") fail(REFUSAL);
  const session = { projectId: value("--project-id"), sessionId: "Ghelper", title: value("--title"), agentId: args[2], activity: "working", lifecycleState: "running", lastActiveAt: "2026-01-10T12:00:01Z" };
  world.inventory[id].sessions.push(session);
  fs.writeFileSync(dir + "/world.json", JSON.stringify(world));
  const globalRef = [id, session.projectId, session.sessionId].join(":");
  if (world.mode === "asleep") fail("Created session " + globalRef + ", but its agent did not start: x.");
  answer({ globalRef });
} else if (name === "agents send") {
  if (!args.includes("--as-user")) fail(NO_CALLER);
  if (world.mode === "unsent") fail(NO_CALLER);
  if (world.mode === "uncertain") fail("Message delivery failed or is uncertain: x Inspect chat and queue before retrying.");
  if (!args.includes("--main-coordinator")) {
    const known = Object.entries(world.inventory).some(([id, { sessions }]) => sessions.some((row) => [id, row.projectId, row.sessionId].join(":") === args[3]));
    if (!known) fail("No matching session found.");
    answer({ status: "delivered", queuedReason: "starting", recipient: { globalRef: args[3] } });
    process.exit(0);
  }
  const session = world.inventory[id].sessions.find((row) => row.projectId === value("--project-id") && row.coordinatorRole === "coordinator");
  const globalRef = [id, session.projectId, session.sessionId].join(":");
  answer({ status: "pending", queuedReason: world.mode === "asks" ? "waitingForAnswer" : undefined, recipient: { globalRef }, mainCoordinator: { globalRef } });
} else if (name === "question show") {
  const found = (world.questions ?? []).filter(({ tag }) => args[2].split(".").includes(tag));
  if (found.length === 0) fail("Ghostex has nothing tagged " + args[2] + " in this chat.");
  answer({ questions: found, missing: [] });
} else if (name === "extensions state") {
  if (world.mode === "readonly") fail("The settings can't be written.");
  const [, key, text] = /^preferences\\.(\\w+)=(.*)$/.exec(value("--set"));
  const file = dir + "/preferences.json";
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, "utf8")), [key]: JSON.parse(text) }));
  answer({ extension: { id: args[2] } });
} else fail("unexpected call");
`, { mode: 0o755 });
process.env.PATH = bin;

const url = (repo, id) => `https://gitlab.example/${repo}/-/merge_requests/${id}`;
const view = (id, repo, summary) => ({
  id, ref: `${repo}!${id}`, title: `Пример ${id}`, url: url(repo, id), author: "Иван Примеров", draft: false, sha: `sha${id}`, has_conflicts: false,
  detailed_merge_status: "need_rebase", updatedAt: "2026-01-10T08:00:00Z", summary,
});
const COMPUTERS = [{ name: "build-01", serverId: "S0h", agentAccess: true, waitingForApproval: null }];
const boss = { projectId: "P1", sessionId: "Gboss", title: "Главный", agentId: "codex", coordinatorRole: "coordinator", activity: "idle", lifecycleState: "running", lastActiveAt: "2026-01-10T07:00:00Z" };
const thread = { projectId: "P1", sessionId: "Gwork", title: "Ребейз MR app!2", agentId: "claude", coordinatorRole: "thread", coordinatorProjectId: "P1", coordinatorSessionId: "Gboss", activity: "working", lifecycleState: "running", lastActiveAt: "2026-01-10T11:00:00Z" };
const project = (projectId, repo, path, more = {}) => ({ projectId, name: path.split("/").at(-1), path, gitRemoteOriginUrl: `git@gitlab.example:${repo}.git`, gitRepositoryRootPath: path, pathState: "available", ...more });
const PROJECTS = [project("P1", "team/app", "/home/me/work/app"), project("P2", "team/lib", "/home/me/work/lib"), project("P3", "team/tool", "/home/me/tool"), { projectId: "P0", name: "No project", path: "/home/me/.local/none", isNoProject: true }];
const linkTo = (repo, id, source = "user") => ({ items: [{ kind: "pullRequest", source, url: url(repo, id) }] });

/** Own MRs app!2 and new!3 and a review app!1; nothing of them is open on this computer. */
async function setup({ sessions = [boss], projects = PROJECTS, computers = COMPUTERS, mode = "", dir, granted, preferences = {}, inventory = { S0h: { projects, sessions } } } = {}) {
  dir ??= await mkdtemp(join(root, "app-"));
  process.env.FAKE_DIR = dir;
  const world = { computers, inventory, mode };
  const change = (value) => writeFile(join(dir, "world.json"), JSON.stringify(Object.assign(world, value)));
  await change({});
  const calls = async (name = "") => (await readFile(join(dir, "calls"), "utf8").catch(() => "")).split("\n").filter(Boolean).map((line) => JSON.parse(line)).filter((args) => args.join(" ").startsWith(name));
  const clock = { now: START };
  const mock = await startMock({ sessions: [], granted });
  // The settings live in Ghostex: the fake CLI writes them and the API reads them.
  const settings = join(dir, "preferences.json");
  await writeFile(settings, JSON.stringify(preferences));
  Object.defineProperty(mock, "preferences", { get: () => JSON.parse(readFileSync(settings, "utf8")) });
  const ghostex = createGhostex({ url: mock.url, token: "mock-token" });
  const logged = [];
  const log = Object.assign((line) => logged.push(line), { change: () => {} });
  const mine = { open: 0, toAnswer: 0, othersAt: 0 };
  const app = createApp({
    ghostex,
    makeGitlab: () => ({ refresh: async () => ({ data: { reviews: [view(1, "team/app", { approvedByMe: false, myLastAt: 0, theirLastAt: 0, othersAt: 0 })], own: [view(2, "team/app", mine), view(3, "team/new", mine)] } }) }),
    github: { refresh: async () => ({ data: { pulls: [] } }) },
    log,
    readLinks: async () => ({ links: { items: [] } }),
    readRepos: async () => [],
    hidden: createHidden({ dir }),
    handed: createHanded({ dir, now: () => clock.now }),
    readMachines: createMachines({ log, now: () => clock.now }),
    now: () => clock.now,
    hold: 100,
  });
  const following = ghostex.follow((event) => app.onEvent(event)).catch(() => {});
  await app.refreshAll();
  const blocks = (surface = "panels") => mock[surface].at(-1).blocks;
  const block = (id) => blocks().find((item) => item.id === id);
  const row = (id) => blocks().flatMap(({ items = [] }) => items).find((item) => item.id === id);
  const until = async (done) => {
    for (let i = 0; i < 500 && !(await done()); i++) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.ok(await done(), "the panel did not change");
    assert.deepEqual(mock.refused, []);
  };
  return { app, mock, change, world, calls, clock, logged, block, row, until, dir, close: async () => (app.stop(), await mock.close(), following) };
}

const titles = (item) => item.menu.map(({ title }) => title).filter((title) => !/^Скрыть/.test(title));
const remote = (item) => titles(item).filter((title) => title.startsWith("На "));
const value = (args, name) => args[args.indexOf(name) + 1];
const REBASE = "На build-01: ребейз";

test("пункт на каждый доступный компьютер, после местного; данные в пункте называют компьютер", async () => {
  const two = { S0h: { projects: PROJECTS, sessions: [] }, S0k: { projects: [], sessions: [] }, S0z: { projects: [], sessions: [boss] } };
  const { row, block, calls, mock, close } = await setup({
    inventory: two,
    computers: [{ name: "zeta", serverId: "S0k", agentAccess: true }, ...COMPUTERS, { name: "closed", serverId: "S0z", agentAccess: false }, { name: "later", serverId: "S0w", agentAccess: true, waitingForApproval: "Approve it" }],
  });
  assert.deepEqual(titles(row("mr-2")), ["Создать проект и сделать ребейз", REBASE, "На zeta: ребейз"]);
  assert.deepEqual(titles(row("top-mr-1")).slice(1), ["На build-01: ревью", "На zeta: ревью"]);
  assert.deepEqual(row("mr-2").menu[1].action, { extension: { name: "start-remote", data: "S0h" } });
  assert.deepEqual(row("mr-2").action, { openUrl: url("team/app", 2) });
  // A computer whose Agent access is off is not even read.
  assert.deepEqual((await calls("sessions")).map((args) => value(args, "--computer")).sort(), ["S0h", "S0k"]);
  assert.equal(block("problems"), undefined);
  assert.deepEqual(mock.refused, []);
  await close();
});

test("без разрешения cli другие компьютеры не читаются и в меню их нет", async () => {
  const { row, calls, close } = await setup({ granted: ["projects.read", "sessions.read", "sessions.open", "agents.start", "exec", "network"] });
  assert.deepEqual([remote(row("mr-2")), await calls()], [[], []]);
  await close();
});

test("там есть координатор: он получает задачу, у MR отметка с именем компьютера", async () => {
  const { app, mock, calls, row, until, clock, logged, dir, change, world, close } = await setup();
  mock.tap("top-mr-2", REBASE);
  await until(() => row("mr-2").badge === "отправляю");
  assert.equal(row("mr-2").subtitle, "app!2 · отправляю задачу координатору на build-01 · Мой MR · 4 ч");
  assert.deepEqual([titles(row("mr-2")), remote(row("mr-1"))], [[], ["На build-01: ревью"]]);
  await until(() => row("mr-2").badge === "запущено");
  assert.equal(row("mr-2").subtitle, "app!2 · задача отправлена координатору на build-01 · Мой MR · 4 ч");
  assert.deepEqual(row("mr-2").action, { extension: { name: "open-remote", data: "S0h:P1:Gboss" } });
  const [send, ...more] = await calls("agents send");
  assert.deepEqual([more, await calls("coordinator"), await calls("notify")], [[], [], []]);
  assert.deepEqual(send.slice(0, -2), ["agents", "send", "--as-user", "--main-coordinator", "--computer", "S0h", "--project-id", "P1", "--if-none", "create", "--title", "Координатор app"]);
  assert.match(send.at(-2), new RegExp(`^MR: ${url("team/app", 2)}\nЭто мой MR, состояние: ребейз\\..*Не мержи, не аппрувь.*\nСессию, .* свяжи с ним: ghostex link add ${url("team/app", 2)} --session <сессия>\\.`));
  assert.doesNotMatch(send.at(-2), /клонируй/);
  assert.equal(logged.at(-1), "Запуск на другом компьютере: mr-2: задача отправлена координатору на build-01, сессия S0h:P1:Gboss");

  clock.now += 4 * MINUTE;
  await app.publish();
  assert.match(row("mr-2").subtitle, /^app!2 · у координатора на build-01 · /);
  assert.deepEqual(titles(row("mr-2")), ["На build-01: ещё одна сессия, ребейз", "Открыть координатора"]);
  assert.deepEqual(Object.values(JSON.parse(await readFile(join(dir, "handed.json"), "utf8")).handed).map(({ session }) => session), ["S0h:P1:Gboss"]);

  // Its thread links itself to the MR: an ordinary session of the MR from now on.
  await change({ inventory: { S0h: { projects: PROJECTS, sessions: [boss, { ...thread, links: linkTo("team/app", 2) }] } } });
  await app.refreshMachines();
  assert.doesNotMatch(row("mr-2").subtitle, /у координатора/);
  assert.deepEqual(row("mr-2-S0h-Gwork"), { id: "mr-2-S0h-Gwork", title: "↳ Ребейз MR app!2", dot: "yellow", trailing: "build-01 · работает", action: { extension: { name: "open-remote", data: "S0h:P1:Gwork" } } });
  assert.deepEqual([row("mr-2").action, titles(row("mr-2"))], [{ extension: { name: "open-remote", data: "S0h:P1:Gwork" } }, ["Открыть в GitLab", "Открыть сессию: Ребейз MR app!2 (работает)"]]);
  assert.deepEqual(JSON.parse(await readFile(join(dir, "handed.json"), "utf8")).handed, {});
  assert.equal(world.inventory.S0h.sessions.length, 2);
  await close();
});

test("репозитория там нет: проект создаёт отдельная сессия, потом MR переходит к координатору", async () => {
  const { app, mock, calls, row, until, clock, change, close } = await setup();
  mock.tap("mr-3", REBASE);
  await until(() => row("mr-3").badge === "отправляю");
  assert.match(row("mr-3").subtitle, / · запускаю создание проекта на build-01 · /);
  await until(() => row("mr-3").badge === "запущено");
  const [create, ...more] = await calls("agents create");
  // Ghostex refuses to add a folder of another computer, so that is not even tried.
  assert.deepEqual([more, await calls("coordinator"), create.includes("--task")], [[], [], false]);
  assert.deepEqual([create[2], value(create, "--computer"), value(create, "--project-id"), value(create, "--title")], ["claude", "S0h", "P1", "Проект new"]);
  const [send, ...others] = await calls("agents send");
  assert.deepEqual([send.slice(0, 4), send.length, others], [["agents", "send", "--as-user", "S0h:P1:Ghelper"], 6, []]);
  const task = send[4];
  assert.match(task, /git clone 'git@gitlab\.example:team\/new\.git' '\/home\/me\/work\/new'\. Если в ней что-то другое, ничего не меняй и спроси меня\.\n/);
  assert.match(task, /\nghostex coordinator create --path '\/home\/me\/work\/new' --title 'Координатор new' --goal '.*' --start --task 'MR: /);
  assert.match(task, new RegExp(`Не мержи, не аппрувь[^]*ghostex link add ${url("team/new", 3)} --session <сессия>`));
  const helper = { extension: { name: "open-remote", data: "S0h:P1:Ghelper" } };
  assert.deepEqual(row("mr-3").action, helper);

  clock.now += 4 * MINUTE;
  await app.publish();
  assert.match(row("mr-3").subtitle, /^new!3 · создаётся проект на build-01 · /);
  assert.ok(titles(row("mr-3")).includes("Открыть сессию"));
  // Another click makes no second one.
  mock.tap("mr-3", "На build-01: ещё одна сессия, ребейз");
  await until(() => row("mr-3-failed"));
  assert.deepEqual([row("mr-3-failed").title, row("mr-3-failed").action, (await calls("agents create")).length], ["Проект на build-01 ещё не создан", helper, 1]);

  // It is done: the project is there, its coordinator works on the task.
  const made = { ...boss, projectId: "Pnew", sessionId: "Gboss2", title: "Координатор new" };
  const old = { projectId: "P1", sessionId: "Ghelper", title: "Проект new", agentId: "claude", activity: "idle", lifecycleState: "running", lastActiveAt: "2026-01-10T12:03:00Z" };
  await change({ inventory: { S0h: { projects: PROJECTS, sessions: [boss, old] } } });
  await app.refreshMachines();
  clock.now += 11 * MINUTE;
  await app.publish();
  assert.match(row("mr-3").subtitle, /^new!3 · проект на build-01 ещё не создан · /);
  await change({ inventory: { S0h: { projects: [...PROJECTS, project("Pnew", "team/new", "/home/me/work/new")], sessions: [boss, old, made] } } });
  await app.refreshMachines();
  assert.match(row("mr-3").subtitle, /^new!3 · у координатора на build-01 · /);
  mock.tap("mr-3", "На build-01: ещё одна сессия, ребейз");
  await until(async () => (await calls("agents send")).length === 2);
  assert.equal(value((await calls("agents send"))[1], "--project-id"), "Pnew");
  await until(() => row("mr-3").badge === "запущено");
  await close();
});

test("создать там проект не удалось: причина под MR, а созданная сессия не запускается второй раз", async () => {
  const press = async (options) => {
    const made = await setup(options);
    await made.change({ agents: options.agents });
    made.mock.tap("mr-3", REBASE);
    await made.until(() => made.row("mr-3-failed"));
    const failed = made.row("mr-3-failed");
    const seen = [failed.title, failed.subtitle, failed?.action?.extension?.data, remote(made.row("mr-3")).length];
    await made.close();
    return seen;
  };
  assert.deepEqual([
    await press({ mode: "refused" }),
    await press({ mode: "asleep" }),
    await press({ mode: "uncertain" }),
    await press({ mode: "unsent" }),
    await press({ agents: [] }),
    await press({ projects: [], sessions: [] }),
  ], [
    ["Сессия не создана", `Ghostex отказал: ${REFUSAL}`.slice(0, 189) + "…", undefined, 1],
    ["Сессия создана, но агент не запустился", "Закройте её и запустите ещё раз", "S0h:P1:Ghelper", 0],
    ["Сессия создана, но задача могла не дойти", "Откройте её чат и проверьте", "S0h:P1:Ghelper", 0],
    ["Сессия создана, но задача не дошла", "Закройте её и запустите ещё раз. Ghostex отказал: Cannot identify the caller. Run inside a Ghostex agent session with GHOSTEX_SESSION_TOKEN set (an inherited variable like ZMX_SESSION alone…", "S0h:P1:Ghelper", 0],
    ["Сессия не создана", "На том компьютере не настроен ни один агент", undefined, 1],
    ["На build-01 нет открытых проектов", "Запускать не в чем: откройте там в Ghostex любой проект и повторите", undefined, 1],
  ]);
});

test("длинная причина видна целиком: абзацем над списком, строка над проектами ведёт к нему", async () => {
  const { mock, app, block, row, until, clock, close } = await setup({ mode: "refused" });
  assert.equal(block("you-why"), undefined);
  mock.tap("mr-3", REBASE);
  await until(() => row("mr-3-failed"));
  const words = REFUSAL.replace("SOME_SETTING", "`SOME_SETTING`").replace("*that*", "`*that*`");
  const ids = (surface) => mock[surface].at(-1).blocks.map(({ id }) => id);
  for (const surface of ["panels", "sidePanels"]) {
    const why = mock[surface].at(-1).blocks.find(({ id }) => id === "you-why");
    assert.deepEqual([why.type, why.text], ["text", `**new!3: сессия не создана**\n\nGhostex отказал: ${words}`]);
    assert.equal(ids(surface).indexOf("you-why") + 1, ids(surface).indexOf("you"));
  }
  for (const id of ["mr-3-failed", "top-mr-3-failed"]) assert.deepEqual(row(id).action, { openView: "ghostex-my-work" });
  clock.now += 11 * MINUTE;
  await app.publish();
  assert.equal(block("you-why"), undefined);
  await close();
});

test("сессия, создающая проект, запускается в ближайшем проекте вокруг папки, иначе в соседнем", () => {
  const at = (projectId, path, more = {}) => ({ projectId, path, repo: null, kind: "main", noProject: false, ...more });
  const none = at("none", "/home/me/.local/none", { noProject: true });
  const home = at("home", "/home/me");
  const work = at("work", "/home/me/work");
  const lib = at("lib", "/srv/lib", { repo: "h/team/lib" });
  const app = at("app", "/home/me/work/app", { repo: "h/team/app" });
  const host = (folder, ...projects) => hostFor(folder, { projects });
  assert.deepEqual([
    host("/home/me/work/new", none, home, lib, app, work),
    host("/home/me/work/new", none, lib, app),
    host("~/projects/new", none, home, lib),
    host("/home/me/work/new", none, home, at("near", "/home/me/wor")),
    host("/data/new", none),
    host("/data/new"),
  ], ["work", "app", "lib", "home", "none", null]);
});

test("команда для координатора выдерживает кавычки в тексте и домашнюю папку", async () => {
  const text = projectTask({ url: "u", folder: "~/my code/new", clone: "c", title: "It's", goal: "$(x) `y`", task: "a 'b'\nc" });
  const command = text.split("\n").slice(3).join("\n").replace(/\n3\. [^]*$/, "");
  const { stdout } = spawnSync("/bin/sh", ["-c", command.replace(/^ghostex/, `'${process.execPath}' -e 'console.log(JSON.stringify(process.argv.slice(1)))' --`)], { encoding: "utf8", env: { HOME: "/h" } });
  assert.deepEqual(JSON.parse(stdout), ["coordinator", "create", "--path", "/h/my code/new", "--title", "It's", "--goal", "$(x) `y`", "--start", "--task", "a 'b'\nc"]);
});

test("проект там есть, координатора нет: создаётся в этом проекте и без клонирования", async () => {
  const { mock, calls, row, until, close } = await setup({ sessions: [] });
  mock.tap("mr-2", REBASE);
  await until(() => row("mr-2").badge === "отправляю");
  // Another MR of this repository waits for its coordinator, other repositories do not.
  assert.deepEqual([remote(row("mr-1")), remote(row("mr-3"))], [[], [REBASE]]);
  await until(() => row("mr-2").badge === "запущено");
  const [create] = await calls("coordinator create");
  assert.deepEqual([value(create, "--project-id"), create.includes("--path")], ["P1", false]);
  assert.doesNotMatch(value(create, "--task"), /клонируй/);
  assert.deepEqual(remote(row("mr-1")), ["На build-01: ревью"]);
  await close();
});

test("перед запуском компьютер перечитывается: чужой новый координатор не получает двойника, а без связи ничего не создаётся", async () => {
  const { mock, calls, change, row, until, close } = await setup({ sessions: [] });
  await change({ inventory: { S0h: { projects: PROJECTS, sessions: [boss] } } });
  mock.tap("mr-2", REBASE);
  await until(() => row("mr-2").badge === "запущено");
  assert.deepEqual([(await calls("agents send")).length, await calls("coordinator")], [1, []]);
  await change({ down: "S0h" });
  mock.tap("mr-3", REBASE);
  await until(() => row("mr-3-failed"));
  assert.equal(row("mr-3-failed").title, "Нет связи с build-01");
  assert.deepEqual([(await calls("agents send")).length, await calls("coordinator")], [1, []]);
  await close();
});

test("запуск там не удался: причина под MR, повтор есть только когда ничего не создано", async () => {
  const press = async (options) => {
    const made = await setup(options);
    made.mock.tap("mr-2", REBASE);
    await made.until(() => made.row("mr-2-failed") || made.row("mr-2").badge === "запущено");
    const failed = made.row("mr-2-failed");
    const seen = [failed?.title ?? made.row("mr-2").subtitle, failed?.subtitle, failed?.action?.extension?.data, remote(made.row("mr-2")).length];
    await made.close();
    return seen;
  };
  assert.deepEqual([
    await press({ sessions: [], mode: "refused" }),
    await press({ sessions: [], mode: "asleep" }),
    await press({ mode: "uncertain" }),
    await press({ mode: "asks" }),
    await press({ projects: [project("P2", "team/lib", "/srv/app")], preferences: { remoteFolder: "/srv/" } }),
  ], [
    ["Координатор не создан", "Ghostex отказал: No agent is configured.", undefined, 1],
    ["Координатор создан, но агент не запустился", "Откройте его чат, чтобы запустить агента", "S0h:P1:Gboss2", 0],
    ["Задача не отправлена", "Ghostex не подтвердил доставку. Сначала проверьте чат координатора", undefined, 0],
    ["app!2 · задача ждёт, пока вы ответите координатору на build-01 · Мой MR · 4 ч", undefined, undefined, 0],
    ["Папка занята: /srv/app", "На build-01 это проект с другим репозиторием, укажите другую папку в настройках", undefined, 1],
  ]);
});

test("все удалённые сессии в списке: ждущая, работающая, простаивающая; одинаковые номера не смешиваются", async () => {
  const sessions = [
    { ...boss, awaitingAnswer: true },
    { ...thread, awaitingApproval: true, coordinatorRole: undefined, sessionId: "Gask", title: "Проверка сборки" },
    { ...thread, title: "Обновление" },
    { ...boss, sessionId: "Gidle", coordinatorRole: undefined, title: "Разбор логов", activity: "idle" },
    { ...boss, sessionId: "Gterm", agentId: null, title: "bash", activity: "working" },
    { ...boss, sessionId: "Gsleep", lifecycleState: "sleeping", title: "Спит" },
  ];
  const { app, mock, block, row, calls, logged, until, close } = await setup({ sessions });
  mock.sessions = [{ session: "P1:Gwork", projectId: "P1", sessionId: "Gwork", title: "Местная", role: "session", activity: "working", lifecycleState: "running", pendingQuestionCount: 0, lastActiveAt: "2026-01-10T09:00:00Z", work: null }];
  await app.refreshSessions();
  assert.equal(block("waiting").title, "Ждут вашего ответа (2)");
  assert.deepEqual(block("waiting").items.map(({ title, dot, trailing }) => [title, dot, trailing]), [["Сессия: Проверка сборки", "red", "app · build-01 · ждёт одобрения"], ["Координатор: Главный", "blue", "app · build-01 · ждёт ответа"]]);
  assert.deepEqual(block("agents").items.map(({ id, trailing, session }) => [id, trailing, session]), [["s-S0h-Gwork", "app · build-01", undefined], ["s-Gwork", "Проект без названия", "P1:Gwork"]]);
  assert.deepEqual(block("idle").items, [
    { id: "in-S0h-P1", icon: "folder", title: "app", trailing: "build-01" },
    { id: "s-S0h-Gidle", title: "Разбор логов", dot: "gray", trailing: "5 ч", action: { extension: { name: "open-remote", data: "S0h:P1:Gidle" } } },
  ]);
  assert.deepEqual(mock.panels.at(-1).badge, { count: 5, tone: "urgent" });
  mock.act(row("s-S0h-Gwork").action);
  await until(async () => (await calls("ghostex://")).length === 1);
  assert.deepEqual(await calls("ghostex://"), [["ghostex://session/S0h:P1:Gwork"]]);
  await app.onEvent({ type: "panelAction", name: "open-remote", data: "S0h:P1:Gother" });
  assert.deepEqual([(await calls("ghostex://")).length, logged.at(-1)], [1, "Открыть сессию: щелчок пропущен, такой сессии нет"]);
  await close();
});

test("текст вопроса местной сессии читается у Ghostex и уходит вместе с вопросом", async () => {
  const { app, mock, change, calls, clock, block, close } = await setup({ sessions: [] });
  const local = { session: "P1:Gboss", projectId: "P1", sessionId: "Gboss", title: "Главный", role: "coordinator", activity: "idle", lifecycleState: "running", pendingQuestionCount: 1, lastActiveAt: "2026-01-10T09:00:00Z", work: null };
  await change({ questions: [{ tag: "Q3", title: "Смержить?", state: "answered" }, { tag: "Q4", title: "Опубликовать?", state: "open" }] });
  mock.sessions = [local];
  await app.refreshSessions();
  await app.tick();
  assert.deepEqual(block("waiting").items.map(({ id, title }) => [id, title]), [["s-Gboss", "Координатор: Главный"], ["q-Gboss-Q4", "Опубликовать?"]]);
  assert.deepEqual((await calls("question show"))[0].slice(-3), ["--session", "P1:Gboss", "--json"]);
  const read = (await calls("question show")).length;
  mock.sessions = [{ ...local, pendingQuestionCount: 0 }];
  clock.now += 60_000;
  await app.refreshSessions();
  await app.tick();
  assert.equal(block("waiting"), undefined);
  assert.equal((await calls("question show")).length, read);
  await close();
});

test("нет связи: пункта в меню нет, данные остаются с отметкой, отметка у MR не снимается", async () => {
  const sessions = [boss, { ...thread, links: linkTo("team/app", 2) }, { ...thread, sessionId: "Gask", title: "Вопрос", awaitingAnswer: true }];
  const { app, mock, change, block, row, until, clock, logged, close } = await setup({ sessions });
  mock.tap("mr-3", REBASE);
  await until(() => row("mr-3").badge === "запущено");
  clock.now += 10 * MINUTE;
  for (const world of [{ down: "S0h" }, { down: null, computers: [] }]) {
    await change(world);
    await app.refreshMachines();
    const [problem] = block("problems").items;
    assert.deepEqual([problem.id, problem.title], ["machine-S0h-problem", "build-01: нет связи"]);
    assert.match(problem.subtitle, /^Показаны данные на \d\d:\d\d$/);
    assert.deepEqual([row("mr-2-S0h-Gwork").trailing, row("mr-2-S0h-Gwork").dot], ["build-01 · нет связи", "gray"]);
    assert.deepEqual([remote(row("mr-1")), row("in-S0h-P1").trailing], [[], "build-01 · нет связи"]);
    assert.match(row("mr-3").subtitle, /создаётся проект на build-01/);
    assert.equal(row("unstarted-S0h-Ghelper"), undefined);
  }
  await app.onEvent({ type: "panelAction", name: "start-remote", itemId: "mr-1", data: "S0h" });
  assert.match(logged.at(-1), /щелчок пропущен, с этим компьютером нет связи$/);
  await app.publish();
  assert.deepEqual([row("mr-1-failed").title, row("mr-1-failed").subtitle], ["Не запущено", "С этим компьютером нет связи"]);
  // Back again, and the coordinator is no longer there.
  await change({ computers: COMPUTERS, inventory: { S0h: { projects: PROJECTS, sessions: [boss] } } });
  await app.refreshMachines();
  assert.deepEqual([block("problems"), remote(row("mr-1")), /проект на build-01/.test(row("mr-3").subtitle)], [undefined, ["На build-01: ревью"], false]);
  // Agent access was turned off: the computer goes at once with its sessions.
  await change({ computers: [{ ...COMPUTERS[0], agentAccess: false }] });
  await app.refreshMachines();
  assert.deepEqual([block("problems"), row("in-S0h-P1"), remote(row("mr-1"))], [undefined, undefined, []]);
  await close();
});

test("удалённый координатор с проектом в названии: проект справа в обоих списках, и без связи тоже", async () => {
  const sessions = [{ ...boss, title: "Координатор app", awaitingAnswer: true }, { ...thread, title: "Обновление" }];
  const { app, mock, change, close } = await setup({ sessions });
  const shown = () => ["panels", "sidePanels"].map((surface) => mock[surface].at(-1).blocks
    .filter(({ id }) => id === "waiting" || id === "agents")
    .flatMap(({ items }) => items.map(({ title, trailing }) => [title, trailing])));
  const both = (rows) => [rows, rows];
  assert.deepEqual(shown(), both([["Координатор app", "app · build-01 · ждёт ответа"], ["Сессия: Обновление", "app · build-01"]]));
  await change({ down: "S0h" });
  await app.refreshMachines();
  assert.deepEqual(shown(), both([["Координатор app", "app · build-01 · нет связи"], ["Сессия: Обновление", "app · build-01 · нет связи"]]));
  await close();
});

test("отметка переживает перезапуск, даже если компьютер ещё не ответил", async () => {
  const first = await setup();
  first.mock.tap("mr-2", REBASE);
  await first.until(() => first.row("mr-2").badge === "запущено");
  await first.close();
  const again = await setup({ dir: first.dir, computers: [] });
  again.clock.now += 5 * MINUTE;
  await again.app.refreshAll();
  assert.match(again.row("mr-2").subtitle, /^app!2 · у координатора на другом компьютере · /);
  assert.equal((await again.calls("agents send")).length, 1);
  await again.close();
});

test("пока там идёт работа, компьютер читается чаще, чем GitLab", async () => {
  const reads = async (sessions) => {
    const { app, calls, clock, close } = await setup({ sessions });
    const before = (await calls("sessions")).length;
    for (let i = 0; i < 3; i++) (clock.now += 16_000, await app.tick());
    const after = (await calls("sessions")).length;
    await close();
    return after - before;
  };
  assert.deepEqual([await reads([thread]), await reads([boss])], [3, 0]);
});

const TWO = { computers: [...COMPUTERS, { name: "alpha", serverId: "S0k", agentAccess: true }], inventory: { S0h: { projects: PROJECTS, sessions: [boss] }, S0k: { projects: [], sessions: [] } } };
const LOCAL = "На этом компьютере: создать проект и сделать ребейз";
const block = (id, panel) => panel.at(-1).blocks.find((item) => item.id === id);
const picks = (panel) => block("machine", panel).items.map(({ title, trailing, action }) => [title, trailing, action?.extension.data]);

test("машина из настроек первая в меню обеих поверхностей, местный запуск подписан; пустая настройка ничего не меняет", async () => {
  for (const defaultMachine of ["build-01", "  BUILD-01 ", "S0h", "s0h"]) {
    const { row, mock, close } = await setup({ ...TWO, preferences: { defaultMachine } });
    assert.deepEqual(titles(row("mr-2")), [REBASE, LOCAL, "На alpha: ребейз"]);
    assert.deepEqual(titles(row("top-mr-2")), titles(row("mr-2")));
    const side = mock.sidePanels.at(-1).blocks.flatMap(({ items = [] }) => items).find(({ id }) => id === "mr-2");
    assert.deepEqual(titles(side), titles(row("mr-2")));
    // A click on the row itself starts nothing.
    assert.deepEqual(row("mr-2").action, { openUrl: url("team/app", 2) });
    assert.equal(block("machine", mock.panels).title, "Где запускать: build-01");
    assert.deepEqual([block("problems", mock.panels), mock.refused], [undefined, []]);
    await close();
  }
  // Empty, and this computer by its own name or id, as on the other computer with the same setting.
  for (const defaultMachine of [undefined, "", "Ноутбук", "S0n"]) {
    const { row, mock, close } = await setup({ ...TWO, preferences: { defaultMachine } });
    assert.deepEqual(titles(row("mr-2")), ["Создать проект и сделать ребейз", "На alpha: ребейз", REBASE]);
    assert.equal(block("machine", mock.panels).title, "Где запускать: этот компьютер");
    assert.deepEqual([block("problems", mock.panels), mock.refused], [undefined, []]);
    await close();
  }
});

test("выбор в панели пишется в настройку Ghostex и переставляет меню", async () => {
  const { app, mock, calls, row, until, change, logged, close } = await setup(TWO);
  const choose = (title) => mock.act(block("machine", mock.panels).items.find((item) => item.title === title).action);
  assert.deepEqual([block("machine", mock.panels).folded, picks(mock.panels)], [true, [["Этот компьютер", "выбран", undefined], ["alpha", undefined, "S0k"], ["build-01", undefined, "S0h"]]]);
  choose("build-01");
  await until(() => titles(row("mr-2"))[0] === REBASE);
  assert.deepEqual((await calls("extensions")).at(-1), ["extensions", "state", "ghostex-my-work", "--set", 'preferences.defaultMachine="build-01"', "--json"]);
  assert.equal(mock.preferences.defaultMachine, "build-01");
  assert.deepEqual(picks(mock.panels), [["Этот компьютер", undefined, "here"], ["alpha", undefined, "S0k"], ["build-01", "выбран", undefined]]);
  await change({ mode: "readonly" });
  choose("alpha");
  await until(() => row("pick-failed"));
  assert.deepEqual([row("pick-failed").title, titles(row("mr-2"))[0], mock.preferences.defaultMachine], ["Выбор не сохранён", REBASE, "build-01"]);
  await change({ mode: "" });
  choose("Этот компьютер");
  await until(() => !row("pick-failed") && titles(row("mr-2"))[0] === "Создать проект и сделать ребейз");
  assert.equal(mock.preferences.defaultMachine, "");
  const before = (await calls("extensions")).length;
  await app.onEvent({ type: "panelAction", name: "set-machine", data: "S0other" });
  assert.deepEqual([(await calls("extensions")).length, logged.at(-1)], [before, "Где запускать: щелчок пропущен, такого компьютера нет"]);
  await close();
});

test("выбранная машина недоступна: сказано в меню и в панели, местный запуск только отдельным пунктом", async () => {
  const { app, mock, change, row, until, calls, close } = await setup({ ...TWO, preferences: { defaultMachine: "build-01" } });
  await change({ down: "S0h" });
  await app.refreshMachines();
  const CHECK = "Нет связи с build-01: проверить ещё раз";
  assert.deepEqual(titles(row("mr-2")), [CHECK, LOCAL, "На alpha: ребейз"]);
  assert.equal(block("machine", mock.panels).title, "Где запускать: build-01 (нет связи)");
  assert.deepEqual(picks(mock.panels).at(-1), ["build-01", "выбран · нет связи", undefined]);
  // One row about it, not two.
  assert.deepEqual(block("problems", mock.panels).items.map(({ title }) => title), ["build-01: нет связи"]);
  await change({ down: null });
  mock.tap("mr-2", CHECK);
  await until(() => titles(row("mr-2"))[0] === REBASE);
  assert.deepEqual([await calls("coordinator"), await calls("agents")], [[], []]);
  await close();
});

test("машины из настроек нет среди подключённых: причина названа, выбор можно сбросить", async () => {
  const seen = async (options) => {
    const { row, mock, close } = await setup(options);
    const problem = row("default-machine-problem");
    const result = [titles(row("mr-2")).slice(0, 2), problem.title, block("machine", mock.panels)?.title, block("machine", mock.panels)?.items[0].action?.extension.data];
    assert.deepEqual(mock.refused, []);
    await close();
    return result;
  };
  const preferences = { defaultMachine: "build-1" };
  assert.deepEqual([
    await seen({ ...TWO, preferences }),
    await seen({ computers: [], preferences }),
    await seen({ ...TWO, computers: [...COMPUTERS, { name: "Build-1", serverId: "S0z", agentAccess: false }], preferences }),
    await seen({ ...TWO, computers: [...COMPUTERS, { name: "build-1", serverId: "S0k", agentAccess: true }, { name: "BUILD-1", serverId: "S0z", agentAccess: false }], preferences }),
  ], [
    [["Компьютер build-1 не найден: проверить ещё раз", LOCAL], "Компьютер build-1 не найден", "Где запускать: build-1 (не найден)", "here"],
    [["Компьютер build-1 не найден: проверить ещё раз", LOCAL], "Компьютер build-1 не найден", "Где запускать: build-1 (не найден)", "here"],
    [["Для Build-1 выключен Agent access: проверить ещё раз", LOCAL], "Для Build-1 выключен Agent access", "Где запускать: Build-1 (нет доступа)", "here"],
    [["Имя build-1 у нескольких компьютеров: проверить ещё раз", LOCAL], "Имя build-1 у нескольких компьютеров", "Где запускать: build-1 (имя не одно)", "here"],
  ]);
});

test("в меню не больше 12 пунктов, и выбранная машина не выпадает из него", async () => {
  const many = Array.from({ length: 9 }, (_, i) => ({ name: `build-0${i + 1}`, serverId: `S${i + 1}x`, agentAccess: true }));
  const inventory = Object.fromEntries(many.map(({ serverId }) => [serverId, { projects: PROJECTS, sessions: [boss] }]));
  const { app, mock, row, until, clock, change, close } = await setup({ computers: many, inventory, preferences: { defaultMachine: "build-09" } });
  assert.equal(titles(row("mr-2"))[0], "На build-09: ребейз");
  mock.tap("mr-2", "На build-09: ребейз");
  await until(() => row("mr-2").badge === "запущено");
  clock.now += 4 * MINUTE;
  await change({ down: "S9x" });
  await app.refreshMachines();
  assert.equal(titles(row("mr-2"))[0], "Нет связи с build-09: проверить ещё раз");
  assert.ok(row("mr-2").menu.length <= 12);
  assert.deepEqual(mock.refused, []);
  await close();
});

test("настройка машины: пока компьютеры не прочитаны, без ошибки; при двойном имени пишется ID", () => {
  const machine = (id, name) => ({ id, name, error: null });
  const state = (defaultMachine, more) => ({ defaultMachine, canCreate: true, network: { self: { id: "S0n", name: "laptop" }, closed: [] }, machines: [machine("S0h", "build-01")], ...more });
  assert.equal(targetOf(state("")), null);
  assert.equal(targetOf(state("LAPTOP")), null);
  assert.deepEqual(targetOf(state("build-01", { network: null })), { name: "build-01" });
  assert.equal(targetOf(state("build-01", { network: { failed: true }, machines: [] })).problem, "Список компьютеров не прочитан");
  assert.equal(targetOf(state("build-01", { canCreate: false })).problem, "Другие компьютеры недоступны");
  assert.equal(settingFor("S0h", state("")), "build-01");
  const twins = state("", { machines: [machine("S0h", "laptop"), machine("S0k", "S0h")] });
  assert.deepEqual([settingFor("S0h", twins), settingFor("S0k", twins), settingFor("S0x", twins)], ["S0h", "S0k", undefined]);
  // The id written for a twin finds that very computer.
  assert.equal(targetOf({ ...twins, defaultMachine: "S0h" }).machine.name, "laptop");
  assert.deepEqual([" build-01 ", undefined, 42].map((defaultMachine) => readPreferences({ defaultMachine }).defaultMachine), ["build-01", "", "42"]);
});

test("место для MR: проект с координатором важнее, папка рядом с остальными, адрес клонирования как у соседей", () => {
  const at = (projectId, repo, path, more) => ({ projectId, repo: repo && `gitlab.example/${repo}`, path, origin: repo ? `git@gitlab.example:${repo}.git` : "", kind: "main", empty: !repo, ...more });
  const lead = (projectId) => ({ projectId, role: "coordinator", lifecycleState: "sleeping" });
  const projects = [at("S:P1", "team/app", "/home/me/app"), at("S:P2", "team/app", "/home/me/work/app"), at("S:P3", "team/lib", "/home/me/work/lib")];
  assert.equal(placeFor(url("team/app", 1), { projects, sessions: [lead("S:P2")] }, "").projectId, "S:P2");
  assert.equal(placeFor(url("team/app", 1), { projects, sessions: [] }, "").projectId, "S:P1");
  assert.deepEqual(placeFor(url("team/new", 1), { projects, sessions: [] }, "~/code"), { projectId: null, folder: "~/code/new", taken: false });
  const cloning = [...projects, at("S:P4", null, "/home/me/code/new")];
  assert.deepEqual(placeFor(url("team/new", 1), { projects: cloning, sessions: [] }, "~/code"), { projectId: "S:P4", folder: "~/code/new", taken: false });
  assert.equal(folderFor(url("team/new", 1), { projects }), "/home/me/work/new");
  // Straight in the home folder, or nothing at all: a usual place instead.
  assert.equal(folderFor(url("team/new", 1), { projects: [projects[0]] }), "~/projects/new");
  assert.equal(folderFor(url("team/..", 1), { projects }), null);
  assert.equal(cloneUrl(url("group/sub/new", 1), { projects }), "git@gitlab.example:group/sub/new.git");
  assert.equal(cloneUrl("https://github.com/acme/lib/pull/5", { projects }), "https://github.com/acme/lib.git");
  const origin = (value) => ({ projects: [{ repo: "gitlab.example/team/app", origin: value }] });
  assert.equal(cloneUrl(url("team/new", 1), origin("ssh://git@gitlab.example:2222/team/app.git")), "ssh://git@gitlab.example:2222/team/new.git");
  assert.equal(cloneUrl(url("team/new", 1), origin("https://user:secret@gitlab.example/team/app.git")), "https://gitlab.example/team/new.git");
  assert.deepEqual(["S0h:P1:G1", "P1:G1", "", undefined].map(machineIdOf), ["S0h", null, null, null]);
  assert.deepEqual(["~/code/", "/srv/git", "code", "", "~/a, ~/b"].map((remoteFolder) => readPreferences({ remoteFolder }).remoteFolder), ["~/code", "/srv/git", "", "", ""]);
});
