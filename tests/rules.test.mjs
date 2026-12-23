import assert from "node:assert/strict";
import { test } from "node:test";
import { ownGroup, reviewGroup, summarizeReview, summarizeThreads } from "../src/rules.mjs";

const me = { id: 1, username: "me" };
const AUTHOR = 2;
const at = (hour) => `2026-01-10T${String(hour).padStart(2, "0")}:00:00Z`;
const note = (author, hour, body = "текст", extra = {}) => ({ author: { id: author }, created_at: at(hour), body, system: false, ...extra });
const system = (author, hour, body) => note(author, hour, body, { system: true });
const review = (notes, approvedBy = []) =>
  summarizeReview({ authorId: AUTHOR, approvals: { approved_by: approvedBy }, discussions: notes.map((entry) => ({ notes: [entry].flat() })), me });
const group = (...args) => reviewGroup(review(...args));

test("ревью: без моих действий MR ещё не смотрели", () => {
  assert.equal(group([]), "new");
  assert.equal(group([note(AUTHOR, 1), note(3, 2), system(AUTHOR, 3, "added 2 commits")]), "new");
});

test("ревью: назначение ревьюером и упоминания не считаются моим действием", () => {
  assert.equal(group([system(1, 1, "requested review from @me"), system(1, 2, "mentioned in merge request !5")]), "new");
});

test("ревью: после моего комментария ход автора", () => {
  assert.equal(group([system(AUTHOR, 1, "added 1 commit"), note(1, 2)]), "author");
});

test("ревью: ответ автора или пуш возвращают ход мне", () => {
  assert.equal(group([[note(1, 2), note(AUTHOR, 3)]]), "replied");
  assert.equal(group([note(1, 2), system(AUTHOR, 3, "added 1 commit\n\n<ul>…")]), "replied");
  assert.equal(review([note(1, 2), system(AUTHOR, 3, "added 12 commits")]).theirLastKind, "push");
});

test("ревью: пуш коллеги в ветку тоже возвращает ход, а комментарий другого ревьюера нет", () => {
  assert.equal(group([note(1, 2), system(3, 3, "added 1 commit")]), "replied");
  assert.equal(group([note(1, 2), note(3, 3)]), "author");
});

test("ревью: повторный запрос ревью касается только названных", () => {
  assert.equal(group([note(1, 2), system(AUTHOR, 3, "requested review from @other and @me")]), "replied");
  assert.equal(group([note(1, 2), system(AUTHOR, 3, "requested review from @me2")]), "author");
  assert.equal(group([note(1, 2), system(AUTHOR, 3, "requested review from @other and removed review request for @me")]), "author");
});

test("ревью: закрытый тред это действие того, кто его закрыл", () => {
  const thread = (by) => note(1, 2, "замечание", { resolvable: true, resolved: true, resolved_by: { id: by }, resolved_at: at(5) });
  assert.equal(group([thread(AUTHOR)]), "replied");
  assert.equal(group([thread(1), note(AUTHOR, 4)]), "author");
});

test("ревью: действующий апрув важнее новых событий, снятый не считается", () => {
  const approval = [{ user: { id: 1 }, approved_at: at(2) }];
  assert.equal(group([system(1, 2, "approved this merge request"), system(AUTHOR, 3, "added 1 commit")], approval), "approved");
  assert.equal(group([system(1, 2, "approved this merge request"), system(AUTHOR, 3, "added 1 commit")]), "replied");
  assert.equal(group([], [{ user: { id: 3 }, approved_at: at(2) }]), "new");
});

const open = (...authors) => ({ notes: authors.map((author, i) => note(author, i + 1, "т", { resolvable: true, resolved: false })) });

test("свои MR: ответа ждут треды, где последнее слово не моё", () => {
  const closed = { notes: [note(3, 1, "т", { resolvable: true, resolved: true })] };
  const plain = { notes: [note(3, 1)] };
  assert.deepEqual(summarizeThreads({ discussions: [open(3), open(3, 1), closed, plain], me }), { open: 2, toAnswer: 1, othersAt: Date.parse(at(1)) });
  const moved = open(3, 1);
  moved.notes.push(system(3, 9, "changed this line in version 2 of the diff"));
  assert.equal(summarizeThreads({ discussions: [moved], me }).toAnswer, 0);
});

test("свои MR: следующий шаг по статусу GitLab", () => {
  const none = { open: 0, toAnswer: 0 };
  const step = (status, extra = {}, threads = none) => ownGroup({ detailed_merge_status: status, ...extra }, threads);
  assert.equal(step("mergeable"), "ready");
  assert.equal(step("need_rebase"), "rebase");
  assert.equal(step("conflict"), "rebase");
  assert.equal(step("not_approved"), "review");
  assert.equal(step("ci_must_pass"), "failed");
  assert.equal(step("ci_still_running"), "pipeline");
  assert.equal(step("draft_status", { draft: true }), "draft");
  assert.equal(step("unchecked", { draft: true }), "draft");
  assert.equal(step("unchecked"), "other");
  assert.equal(step("something_new"), "other");
});

test("свои MR: тред без ответа важнее Draft, ребейза и мержа", () => {
  const waiting = { open: 1, toAnswer: 1 };
  for (const status of ["mergeable", "need_rebase", "not_approved"]) assert.equal(ownGroup({ detailed_merge_status: status }, waiting), "threads");
  assert.equal(ownGroup({ detailed_merge_status: "draft_status", draft: true }, waiting), "threads");
  // Answered everywhere, only the reviewer can close them now.
  assert.equal(ownGroup({ detailed_merge_status: "discussions_not_resolved" }, { open: 2, toAnswer: 0 }), "review");
  assert.equal(ownGroup({ detailed_merge_status: "discussions_not_resolved" }, undefined), "other");
});

test("новость от других: пуш, комментарий, снятый Draft, запрос ревью и закрытый тред, но не метки и не свои действия", () => {
  const news = (...notes) => summarizeThreads({ discussions: [{ notes }], me }).othersAt;
  const byOthers = [note(3, 5), system(3, 5, "added 2 commits"), system(AUTHOR, 5, "marked this merge request as **ready**"), system(AUTHOR, 5, "requested review from @me"), note(1, 1, "т", { resolved_by: { id: 3 }, resolved_at: at(5) })];
  for (const entry of byOthers) assert.equal(news(note(AUTHOR, 2), entry), Date.parse(at(5)));
  const quiet = [note(1, 5), system(1, 5, "added 2 commits"), system(3, 5, "added ~12 label"), system(3, 5, "requested review from @other"), system(3, 5, "assigned to @me"), note(1, 1, "т", { resolved_by: { id: 1 }, resolved_at: at(5) })];
  for (const entry of quiet) assert.equal(news(note(AUTHOR, 2), entry), Date.parse(at(2)));
  assert.equal(review([note(3, 4)]).othersAt, Date.parse(at(4)));
});
