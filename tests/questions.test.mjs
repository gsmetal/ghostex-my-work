// The words of the questions: reading them on their own computer and taking them from the panel of another.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createMachines } from "../src/machines.mjs";
import { renderPanels } from "../src/panel.mjs";
import { createQuestions, questionsInPanel } from "../src/questions.mjs";
import { checkPanel } from "./check-panel.mjs";

const START = Date.parse("2026-01-10T12:00:00Z");
const REF = "P1:Gboss";
const ask = (n, title = `Вопрос ${n}`, more = {}) => ({ tag: `Q${n}`, title, state: "open", ...more });
const onPage = (n, title, id = "a1") => ask(n, title, { page: { id, title: "Страница" } });

/** Reads questions out of a list that a test may change, and keeps the tags that were asked for. */
function reader(questions) {
  const clock = { now: START };
  const world = { questions, error: null };
  const asked = [];
  const logged = [];
  const refresh = createQuestions({
    now: () => clock.now,
    log: { change: (subject, message) => message && logged.push(`${subject}: ${message}`) },
    read: async (ref, tags) => {
      asked.push([ref, tags.length]);
      if (world.error) throw world.error;
      return world.questions.filter(({ tag }) => tags.includes(tag));
    },
  });
  return { clock, world, asked, logged, shown: async (count, ref = REF) => (await refresh(new Map([[ref, count]]))).get(ref) };
}

test("вопросы: только открытые, сначала новый, страница одной строкой", async () => {
  const { shown } = reader([ask(1, "Старый", { state: "answered" }), ask(7, "Смержить?"), onPage(19, "Что опубликовать?"), onPage(20, "Какие треды?"), ask(21, "Отозван", { state: "withdrawn" })]);
  assert.deepEqual(await shown(3), [{ id: "Q19", title: "Что опубликовать?", others: 1 }, { id: "Q7", title: "Смержить?", others: 0 }]);
});

test("вопросы: открытый, которого Ghostex уже не считает, не показан", async () => {
  const { shown } = reader([ask(7, "Войти в сервис"), onPage(19, "Что опубликовать?"), onPage(20, "Какие треды?")]);
  assert.deepEqual(await shown(2), [{ id: "Q19", title: "Что опубликовать?", others: 1 }]);
});

test("вопросы: номера могут начинаться не с первого, длинный список кончается числом остальных", async () => {
  const { shown } = reader([1, 2, 3, 4, 5, 6].map((n) => ask(140 + n)));
  assert.deepEqual(await shown(6), [
    { id: "Q146", title: "Вопрос 146", others: 0 },
    { id: "Q145", title: "Вопрос 145", others: 0 },
    { id: "Q144", title: "Вопрос 144", others: 0 },
    { id: "more", rest: 3 },
  ]);
});

test("вопросы: при том же числе читаются не чаще раза в 15 секунд и без полного перебора, ответ на вопрос его убирает", async () => {
  const { clock, world, asked, shown } = reader([ask(3)]);
  await shown(1);
  const first = asked.length;
  await shown(1);
  assert.equal(asked.length, first);
  world.questions = [{ ...ask(3), state: "answered" }, ask(4)];
  clock.now += 15_000;
  assert.deepEqual((await shown(1)).map(({ id }) => id), ["Q4"]);
  assert.deepEqual(asked.slice(first), [[REF, 21]]);
  world.questions = [...world.questions, ask(5)];
  assert.deepEqual((await shown(2)).map(({ id }) => id), ["Q5", "Q4"]);
});

test("вопросы: полный перебор не чаще раза в пять минут, новый вопрос находится и без него", async () => {
  const { clock, world, asked, shown } = reader([{ ...ask(3), state: "answered" }]);
  assert.deepEqual(await shown(1), []);
  const first = asked.length;
  clock.now += 15_000;
  assert.deepEqual(await shown(1), []);
  assert.deepEqual(asked.slice(first), [[REF, 20]]);
  world.questions = [...world.questions, ask(5)];
  clock.now += 15_000;
  assert.deepEqual((await shown(1)).map(({ id }) => id), ["Q5"]);
  world.questions = [ask(1), { ...ask(5), state: "answered" }];
  clock.now += 5 * 60_000;
  assert.deepEqual((await shown(1)).map(({ id }) => id), ["Q1"]);
});

test("вопросы: отказ Ghostex попадает в журнал, старый текст не остаётся", async () => {
  const { clock, world, logged, shown } = reader([ask(3)]);
  await shown(1);
  world.error = new Error("отказ");
  clock.now += 15_000;
  assert.equal(await shown(1), undefined);
  assert.deepEqual(logged, ["Тексты вопросов: не прочитаны: отказ"]);
});

const session = (more = {}) => ({ session: REF, projectId: "P1", sessionId: "Gboss", title: "Shop", role: "coordinator", activity: "idle", lifecycleState: "running", pendingQuestionCount: 3, lastActiveAt: "2026-01-10T10:00:00Z", work: null, ...more });
const src = (data) => ({ data, error: null, okAt: START });
function draw(more) {
  const documents = renderPanels({
    gitlab: src({ reviews: [], own: [] }), github: src(null), projects: src([{ projectId: "P1", title: "shop" }]), sessions: src([]),
    links: new Map(), repos: [], canOpen: true, canStart: true, now: START, ...more,
  });
  const granted = new Set(["sessions.open", "agents.start"]);
  assert.deepEqual([checkPanel(documents.sidebar, granted), checkPanel(documents.sidePanel, granted, { surface: "sidePanel" })], [[], []]);
  return { documents, rows: documents.sidebar.blocks.find(({ id }) => id === "waiting")?.items ?? [] };
}
const QUESTIONS = [{ id: "Q19", title: "Что опубликовать?", others: 1 }, { id: "Q7", title: "Смержить?", others: 0 }];

test("вопросы стоят под строкой координатора, щелчок открывает его чат; без вопросов строк нет", () => {
  const questions = new Map([[REF, QUESTIONS]]);
  const { rows } = draw({ sessions: src([session()]), questions });
  assert.deepEqual(rows, [
    { id: "s-Gboss", title: "Координатор: Shop", session: REF, trailing: "shop · 3 вопроса" },
    { id: "q-Gboss-Q19", icon: "help", title: "Что опубликовать?", trailing: "и ещё 1", action: { focusSession: REF } },
    { id: "q-Gboss-Q7", icon: "help", title: "Смержить?", action: { focusSession: REF } },
  ]);
  assert.deepEqual(draw({ sessions: src([session({ pendingQuestionCount: 0 })]), questions }).rows, []);
  assert.equal(draw({ sessions: src([session()]), questions: new Map() }).rows.length, 1);
});

/** This computer reads another one, whose copy of the extension shows `panel`. */
async function readRemote(panel, more = {}) {
  const row = { projectId: "P1", sessionId: "Gboss", title: "Shop", agentId: "claude", coordinatorRole: "coordinator", activity: "idle", lifecycleState: "running", pendingQuestionCount: 3, lastActiveAt: "2026-01-10T10:00:00Z", ...more };
  const read = createMachines({
    computers: async () => ({ thisComputer: { serverId: "S0n", name: "ноутбук" }, computers: [{ serverId: "S0h", name: "build-01", agentAccess: true }] }),
    inventory: async () => ({ projects: [{ projectId: "P1", name: "shop", path: "/w/shop" }], sessions: [row], extensionPanels: panel && { "ghostex-my-work": { sidebar: { document: panel } } } }),
    log: { change: () => {} },
  });
  return (await read()).machines;
}

test("вопросы другого компьютера берутся из панели расширения на нём, щелчок открывает ту сессию", async () => {
  const { documents } = draw({ sessions: src([session()]), questions: new Map([[REF, QUESTIONS]]) });
  const machines = await readRemote(documents.sidebar);
  const action = { extension: { name: "open-remote", data: "S0h:P1:Gboss" } };
  assert.deepEqual(draw({ machines }).rows, [
    { id: "s-S0h-Gboss", title: "Координатор: Shop", dot: "blue", trailing: "shop · build-01 · 3 вопроса", action },
    { id: "q-S0h-Gboss-Q19", icon: "help", title: "Что опубликовать?", trailing: "и ещё 1", action },
    { id: "q-S0h-Gboss-Q7", icon: "help", title: "Смержить?", action },
  ]);
  assert.deepEqual(draw({ machines: machines.map((machine) => ({ ...machine, error: "нет связи" })) }).rows.map(({ id }) => id), ["s-S0h-Gboss"]);
});

test("текста с другого компьютера нет: строка говорит, где вопрос; отвеченный вопрос из старой панели не показан", async () => {
  const hint = ["q-S0h-Gboss-inbox", "Текст вопроса: Inbox Ghostex, раздел Pings"];
  assert.deepEqual(draw({ machines: await readRemote(undefined) }).rows.slice(1).map(({ id, title }) => [id, title]), [hint]);
  const { documents } = draw({ sessions: src([session()]), questions: new Map([[REF, QUESTIONS]]) });
  assert.deepEqual(draw({ machines: await readRemote(documents.sidebar, { pendingQuestionCount: 0 }) }).rows, []);
});

test("из чужой панели берутся только вопросы сессий того компьютера", () => {
  const items = [{ id: "q-Gboss-Q1", title: "Свой" }, { id: "q-S0m-Gboss-Q2", title: "Третьего компьютера" }, { id: "q-Gboss-inbox", title: "Подсказка" }, { id: "q-Gboss-more", title: "Ещё вопросов: 2" }, { id: "s-Gboss", title: "Сессия" }];
  const panels = { "ghostex-my-work": { sidebar: { document: { blocks: [{ id: "waiting", items }] } } } };
  assert.deepEqual(questionsInPanel(panels, "Gboss").map(({ id }) => id), ["Q1", "more"]);
  for (const broken of [undefined, {}, { "ghostex-my-work": { sidebar: { document: { blocks: {} } } } }]) assert.deepEqual(questionsInPanel(broken, "Gboss"), []);
});
