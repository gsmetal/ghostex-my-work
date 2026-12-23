// The rules Ghostex applies to a panel before it takes it (a subset: what this extension uses), and
// that the icons of the extension's own exist: Ghostex draws a puzzle piece for a missing one.
import { existsSync } from "node:fs";

const IDENT = /^[A-Za-z0-9._-]{1,64}$/;
const SESSION = /^[A-Za-z0-9_-]{1,64}:[A-Za-z0-9_-]{1,64}$/;
const ICON = /^[a-z0-9-]{1,64}$/;
const ownIcon = (value) => value.endsWith(".svg") && !value.includes("..") && existsSync(new URL(`../${value}`, import.meta.url));
const BLOCK = {
  rows: ["items"],
  progress: ["value", "max", "label"],
  text: ["text"],
  buttons: ["items"],
  empty: ["subtitle", "icon", "action"],
};
const ROW = ["id", "icon", "dot", "title", "subtitle", "trailing", "badge", "project", "session", "action", "menu"];

const DOTS = new Set(["green", "yellow", "red", "blue", "gray"]);
const BADGE_TONES = new Set(["attention", "urgent"]);
const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

export function checkPanel(document, granted, { surface = "sidebar", panelFile = false } = {}) {
  const problems = [];
  const fail = (at, why) => problems.push(`${at}: ${why}`);
  const keys = (value, allowed, at) => Object.keys(value).forEach((key) => allowed.includes(key) || fail(at, `unknown key ${key}`));
  const label = (value, at) => {
    if (value === undefined) return;
    if (typeof value !== "string" || !value.trim() || [...value].length > 200) fail(at, "must be 1-200 characters");
  };
  const requiredLabel = (value, at) => {
    if (typeof value !== "string" || !value.trim() || [...value].length > 200) fail(at, "must be 1-200 characters");
  };
  const ident = (value, at) => IDENT.test(value ?? "") || fail(at, `bad id ${value}`);
  const icon = (value, at) => value === undefined || ICON.test(value) || ownIcon(value) || fail(at, `bad icon ${value}`);
  const badge = (value) => {
    if (value === undefined) return;
    if (panelFile && value !== null) {
      fail("document.badge", "badge is set by the running extension, not in the panel file");
      return;
    }
    if (surface !== "sidebar") {
      fail("document.badge", "badge goes on the sidebar panel; a side panel has no mode button to show it on.");
      return;
    }
    if (value === null) return;
    if (!isObject(value)) {
      fail("document.badge", 'must be an object such as {"count": 3, "tone": "attention"}, {} for a dot, or null');
      return;
    }
    keys(value, ["count", "tone"], "document.badge");
    if (value.count !== undefined && value.count !== null && !(Number.isSafeInteger(value.count) && value.count >= 0)) {
      fail("document.badge.count", "must be a whole number, 0 or more");
    }
    if (value.tone !== undefined && value.tone !== null && !BADGE_TONES.has(value.tone)) {
      fail("document.badge.tone", "must be attention or urgent");
    }
  };
  const action = (value, at) => {
    if (value === undefined) return;
    const [[name, target], ...rest] = Object.entries(value);
    if (rest.length > 0) fail(at, "one action only");
    if (name === "openUrl") /^https:\/\//.test(target) || fail(at, "openUrl must be https");
    else if (name === "focusSession") {
      SESSION.test(target) || fail(at, "bad session");
      granted.has("sessions.open") || fail(at, "This action needs the sessions.open permission, which the extension doesn't have.");
    } else if (name === "newAgent") {
      if (!isObject(target)) return fail(at, "newAgent must be an object");
      keys(target, ["project", "draft", "agent"], at);
      requiredLabel(target.project, `${at}.project`);
      if ([...(target.draft ?? "")].length > 4000) fail(at, "draft over 4000");
      granted.has("agents.start") || fail(at, "This action needs the agents.start permission, which the extension doesn't have.");
    } else if (name === "messageCoordinator") {
      if (!isObject(target)) return fail(at, "messageCoordinator must be an object");
      keys(target, ["project", "draft"], at);
      requiredLabel(target.project, `${at}.project`);
      if (typeof target.draft !== "string" || !target.draft.trim() || [...target.draft].length > 4000) {
        fail(`${at}.draft`, "must be 1-4000 characters");
      }
      granted.has("sessions.open") || fail(at, "This action needs the sessions.open permission, which the extension doesn't have.");
    } else if (name === "extension" && isObject(target)) {
      keys(target, ["name", "data"], at);
      ident(target.name, at);
      if (Buffer.byteLength(JSON.stringify(target.data ?? null)) > 4096) fail(at, "data over 4 KiB");
    } else if (name === "extension" || name === "openView") ident(target, at);
    else fail(at, `unexpected action ${name}`);
  };
  const row = (value, at) => {
    keys(value, ROW, at);
    if (value.id !== undefined) ident(value.id, at);
    if (!value.title && !value.session && !value.project) fail(at, "needs a title, session or project");
    if (value.session !== undefined && !SESSION.test(value.session)) fail(at, "bad session");
    for (const key of ["title", "subtitle", "trailing", "badge"]) label(value[key], `${at}.${key}`);
    icon(value.icon, at);
    if (value.dot !== undefined && !DOTS.has(value.dot)) fail(at, `bad dot ${value.dot}`);
    action(value.action, at);
    if ((value.menu?.length ?? 0) > 12) fail(at, "menu over 12");
    for (const item of value.menu ?? []) {
      label(item.title, at);
      icon(item.icon, at);
      action(item.action, at);
    }
  };

  keys(document, ["$schema", "schema", "title", "tabs", "blocks", "badge"], "document");
  badge(document.badge);
  for (const tab of document.tabs ?? []) (keys(tab, ["id", "title", "icon"], "tab"), ident(tab.id, "tab"), label(tab.title, "tab"));
  if (document.schema !== 1) fail("document", "schema must be 1");
  if (Buffer.byteLength(JSON.stringify(document)) > 64 * 1024) fail("document", "over 64 KiB");
  if (document.blocks.length > 64) fail("document", "over 64 blocks");
  if (new Set(document.blocks.map(({ id }) => id)).size !== document.blocks.length) fail("document", "repeated block id");
  for (const block of document.blocks) {
    const at = block.id;
    ident(at, "block");
    if (!BLOCK[block.type]) {
      fail(at, `unexpected type ${block.type}`);
      continue;
    }
    if (block.tab !== undefined && !document.tabs?.some(({ id }) => id === block.tab)) fail(at, `unknown tab ${block.tab}`);
    keys(block, ["id", "type", "title", "tab", "folded", "show", ...BLOCK[block.type]], at);
    label(block.title, at);
    if ((block.folded !== undefined || block.type === "empty") && !block.title) fail(at, "needs a title");
    if (block.type === "empty") label(block.subtitle, at);
    icon(block.icon, at);
    if (block.type === "rows") {
      if (block.items.length > 200) fail(at, "over 200 items");
      block.items.forEach((item, i) => row(item, `${at}[${i}]`));
    }
    if (block.type === "buttons") block.items.forEach((item) => (label(item.title, at), icon(item.icon, at), action(item.action, at)));
    if (block.type === "progress" && !(block.value >= 0 && block.value <= (block.max ?? 100))) fail(at, "bad progress");
    if (block.type === "text" && [...block.text].length > 4000) fail(at, "text over 4000");
  }
  return problems;
}
