import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { KEEP_DAYS, createHidden } from "../src/hidden.mjs";

const DAY = 86_400_000;
const START = Date.parse("2026-01-10T12:00:00Z");
const root = await mkdtemp(join(tmpdir(), "my-work-test-"));
after(() => rm(root, { recursive: true }));

const url = (id) => `https://gitlab.example/team/app/-/merge_requests/${id}`;
const item = (kind, state, { at = 100, status = "not_approved", id = 1, ...mr } = {}) => ({ id: `mr-${id}`, kind, state, mr: { url: url(id), title: "Секретный пример", updatedAt: "2026-01-10T08:00:00Z", detailed_merge_status: status, summary: { othersAt: at }, ...mr } });
const any = () => true;

async function store(dir) {
  const clock = { now: START };
  const lines = [];
  const folder = dir ?? (await mkdtemp(join(root, "data-")));
  const open = () => createHidden({ dir: folder, log: (line) => lines.push(line), now: () => clock.now });
  return { open, hidden: open(), clock, lines, folder, file: join(folder, "hidden.json") };
}

/** Whether an MR hidden as `before` is still hidden once it looks like `after`. */
async function stays(before, ...then) {
  const { hidden } = await store();
  hidden.hide(before, "change");
  for (const next of then) hidden.settle([next], any);
  return hidden.entries.size === 1;
}

test("скрытое до изменений: ревью возвращает только новость от других", async () => {
  const before = item("review", "new");
  assert.equal(await stays(before, item("review", "new", { updatedAt: "2026-01-11T08:00:00Z" })), true);
  // The user answered: the state moved, but nobody else did anything.
  assert.equal(await stays(before, item("review", "author")), true);
  assert.equal(await stays(before, item("review", "replied", { at: 101 })), false);
});

test("скрытое до изменений: свой MR возвращают и новость, и новое состояние, но не идущий пайплайн", async () => {
  const ready = item("own", "ready", { status: "mergeable" });
  const running = item("own", "pipeline", { status: "ci_still_running" });
  const checking = item("own", "other", { status: "checking" });
  assert.equal(await stays(ready, running, checking, item("own", "review", { status: "approvals_syncing" }), ready), true);
  assert.equal(await stays(ready, running, item("own", "failed", { status: "ci_must_pass" })), false);
  assert.equal(await stays(ready, item("own", "rebase", { status: "need_rebase" })), false);
  assert.equal(await stays(ready, item("own", "ready", { status: "mergeable", at: 101 })), false);
  assert.equal(await stays(running, ready), false);
  // Not settled when it was hidden: the first clear answer is what later ones are compared with.
  assert.equal(await stays(checking, ready, ready), true);
  assert.equal(await stays(checking, ready, item("own", "failed", { status: "ci_must_pass" })), false);
});

test("скрытое до изменений: непрочитанные обсуждения ничего не возвращают", async () => {
  const unread = item("own", "rebase", { summary: undefined });
  const threads = item("own", "threads");
  assert.equal(await stays(threads, unread, threads), true);
  assert.equal(await stays(unread, threads, threads), true);
  assert.equal(await stays(unread, threads, item("own", "threads", { at: 101 })), false);
});

test("скрытое до изменений: у PR GitHub виден только сам факт изменения", async () => {
  const pull = (updatedAt) => ({ id: "pr-1", kind: "own", state: "open", mr: { github: true, url: "https://github.com/acme/lib/pull/1", updatedAt } });
  assert.equal(await stays(pull("2026-01-10T08:00:00Z"), pull("2026-01-10T08:00:00Z")), true);
  assert.equal(await stays(pull("2026-01-10T08:00:00Z"), pull("2026-01-10T09:00:00Z")), false);
});

test("скрытое совсем остаётся до «Вернуть» и переживает перезапуск, названий в файле нет", async () => {
  const { hidden, open, folder, file } = await store();
  hidden.hide(item("review", "new"), "forever");
  hidden.hide(item("own", "ready", { id: 2, status: "mergeable" }), "change");
  hidden.settle([item("review", "replied", { at: 999 })], any);
  const text = await readFile(file, "utf8");
  assert.doesNotMatch(text, /Секретный/);
  assert.deepEqual(await readdir(folder), ["hidden.json"]);
  const again = open();
  assert.deepEqual([...again.entries].map(([key, { mode }]) => [key, mode]), [[url(1), "forever"], [url(2), "change"]]);
  again.settle([item("own", "failed", { id: 2, status: "ci_must_pass" })], any);
  again.unhide(item("review", "new"));
  assert.equal(open().entries.size, 0);
});

test("без файла или с испорченным файлом ничего не скрыто, в журнале строка", async () => {
  const { lines, file, open } = await store();
  assert.deepEqual(lines, ["Скрытые MR: файла ещё нет, ничего не скрыто"]);
  for (const text of ["{\"hidden\": {\"a", "", "null", "[]", "{\"version\":1}"]) {
    lines.length = 0;
    await writeFile(file, text);
    assert.equal(open().entries.size, 0);
    assert.equal(lines.length, 1);
    assert.match(lines[0], /файл не прочитан .*ничего не скрыто/);
  }
  lines.length = 0;
  await writeFile(file, JSON.stringify({ version: 1, hidden: { [url(1)]: { mode: "forever", seenAt: START }, [url(2)]: { mode: "x", seenAt: START }, [url(3)]: null } }));
  const hidden = open();
  assert.deepEqual([[...hidden.entries.keys()], lines], [[url(1)], ["Скрытые MR: не разобрано записей 2"]]);
  hidden.hide(item("own", "ready", { id: 4 }), "forever");
  assert.equal(open().entries.size, 2);
});

test("запись давно пропавшего MR забывается, чужого источника нет", async () => {
  const { hidden, open, clock } = await store();
  for (const id of [1, 2, 3]) hidden.hide(item("own", "ready", { id }), "forever");
  const seen = [item("own", "ready", { id: 1 })];
  clock.now += (KEEP_DAYS - 1) * DAY;
  hidden.settle(seen, (address) => address !== url(3));
  assert.equal(hidden.entries.size, 3);
  clock.now += DAY;
  hidden.settle(seen, (address) => address !== url(3));
  assert.deepEqual([...hidden.entries.keys()], [url(1), url(3)]);
  assert.equal(open().entries.size, 2);
});
