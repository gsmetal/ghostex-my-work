// Keeps the state of every source, polls them and publishes the panel when it changed.
import { homedir } from "node:os";
import { createCheckouts } from "./checkouts.mjs";
import { createCoordinator, linkSession, mainCoordinator, normalizeUrl, notify, openSession, readSessionLinks, saveSetting, sendToCoordinator, startSession, startThread } from "./ghostex.mjs";
import { createHanded } from "./handed.mjs";
import { createHidden } from "./hidden.mjs";
import { allSessions, cloneUrl, coordinatorIn, createMachines, hostFor, isHelper, machineById, machineIdOf, placeFor, projectTask, settingFor } from "./machines.mjs";
import { HIDE_ACTIONS, THIS_COMPUTER, hasCoordinator, isStarted, isStarting, offerOf, refOf, renderPanels, startStatus, workOf } from "./panel.mjs";
import { createQuestions } from "./questions.mjs";
import { createRepos, pageRepo, projectFor } from "./repos.mjs";
import { failure, isNetworkFailure, shortReason } from "./run.mjs";
import { pendingQuestions, sessionStatus } from "./work.mjs";

const DEFAULTS = { gitlabHost: "gitlab.com", gitlabMinutes: 1.5, github: true, checkoutFolders: "~/projects", remoteFolder: "", defaultMachine: "" };
const LINKS_MS = 3 * 60_000;
const SESSIONS_DELAY_MS = 2000;
// Other computers send no events. While work goes on there, or has just been sent, they are read this often.
const MACHINES_BUSY_MS = 15_000;
const MACHINES_START_MS = 5 * 60_000;
// How soon the links of one busy session are read again.
const LINKS_AGAIN_MS = 10_000;
// The ages in the panel count minutes, and polling GitLab may be rarer than that.
const AGES_MS = 60_000;
// Creating a coordinator takes a second: without this pause nobody sees that the click worked.
const HOLD_MS = 4000;
// Names as Ghostex shows them in Settings > Extensions.
const PERMISSIONS = {
  "projects.read": "See your projects",
  "sessions.read": "See your sessions",
  "sessions.open": "Open projects and sessions",
  "agents.start": "Start agents",
  exec: "System commands",
  network: "Network access",
  cli: "Ghostex CLI",
};

const readFolders = (text) => [...new Set(String(text ?? "").split(/[,\n]/).map((folder) => folder.trim().replace(/^~(?=\/|$)/, homedir()).replace(/(?<=.)\/+$/, "")).filter((folder) => folder.startsWith("/")))];

export function readPreferences(preferences = {}) {
  const folders = readFolders(preferences.checkoutFolders);
  // "~" stays: it is the home folder of the other computer.
  const remoteFolder = String(preferences.remoteFolder ?? "").trim().replace(/\/+$/, "");
  const host = String(preferences.gitlabHost ?? "").trim().replace(/^https?:\/\//, "").replace(/\/+$/, "");
  const minutes = Number(preferences.gitlabMinutes);
  return {
    gitlabHost: /^[\w.-]+(?::\d+)?$/.test(host) ? host : DEFAULTS.gitlabHost,
    gitlabMinutes: minutes >= 1 && minutes <= 60 ? minutes : DEFAULTS.gitlabMinutes,
    github: String(preferences.github ?? DEFAULTS.github) !== "false",
    checkoutFolders: folders.length > 0 ? folders : readFolders(DEFAULTS.checkoutFolders),
    remoteFolder: /^~?\/[^,\n]+$/.test(remoteFolder) ? remoteFolder : DEFAULTS.remoteFolder,
    defaultMachine: String(preferences.defaultMachine ?? DEFAULTS.defaultMachine).trim(),
  };
}

// `misses` counts the failed reads in a row, also one that the panel doesn't show.
const source = () => ({ data: null, error: null, okAt: null, misses: 0 });
const POLLED = new Set(["gitlab", "github"]);

export function createApp({ ghostex, makeGitlab, github, log, readLinks, readRepos = createRepos(), now = Date.now, hidden = createHidden({ log, now }), handed = createHanded({ log, now }), checkouts = createCheckouts(), questionsOf = createQuestions({ log, now }), readMachines = createMachines({ log, now }), hold = HOLD_MS }) {
  // `starts`: normalized MR address -> { running: "project" | "thread" | "remote" } or what came of the last start.
  const state = { hidden: hidden.entries, handed: handed.entries, starts: new Map(), sessions: source(), projects: source(), questions: new Map(), machines: [], network: null, defaultMachine: "", pickFailed: false, gitlab: source(), github: source(), links: null, repos: null, canOpen: true, canStart: true, canCreate: true, missing: [] };
  let preferences = readPreferences();
  // null while Ghostex hasn't told the grants: then everything is tried and may be refused.
  let granted = null;
  let gitlab = null;
  let gitlabHost = null;
  const published = new Map();
  const running = new Map();
  const lastRun = { gitlab: 0, github: 0, links: 0, machines: 0, panel: 0 };

  const may = (...permissions) => granted === null || permissions.every((permission) => granted.has(permission));

  /** One run of each job at a time; a call during a run waits for that run. */
  const once = (name, job) => {
    if (!running.has(name)) running.set(name, job().finally(() => running.delete(name)));
    return running.get(name);
  };

  /** Puts a source's answer into the state; a failure keeps the last data, marked with its time. */
  async function load(name, title, job) {
    const target = state[name];
    let failure = null;
    try {
      const { data, error = null } = await job();
      target.data = data;
      failure = error;
      if (!error) target.okAt = now();
    } catch (error) {
      failure = error;
    }
    target.misses = failure ? target.misses + 1 : 0;
    // A VPN or DNS that drops out for half a minute is not worth a warning; the next poll tells.
    const passing = failure && POLLED.has(name) && target.misses === 1 && target.okAt !== null && isNetworkFailure(failure);
    target.error = failure && !passing ? (failure.status === 403 ? "нет разрешения" : shortReason(failure)) : null;
    target.progress = null;
    log.change(title, failure?.message ?? null);
  }

  /** Draws the state once and sends each surface its document if it doesn't show it yet. */
  async function putPanel() {
    lastRun.panel = now();
    const documents = renderPanels({ ...state, now: lastRun.panel });
    let failure = null;
    for (const [surface, document] of Object.entries(documents)) {
      const text = JSON.stringify(document);
      if (published.get(surface) === text) continue;
      try {
        await ghostex.putPanel(document, surface);
        published.set(surface, text);
      } catch (error) {
        failure = error;
      }
    }
    return failure;
  }

  let publishing = Promise.resolve();
  function publish() {
    publishing = publishing.then(async () => {
      let failure = await putPanel();
      // Ghostex refuses the whole panel over one action it may not run.
      for (const [flag, permission] of [["canOpen", "sessions.open"], ["canStart", "agents.start"], ["canOpen", "sessions.open"]]) {
        if (!state[flag] || !failure?.message.includes(permission)) continue;
        state[flag] = false;
        failure = await putPanel();
      }
      log.change("Панель", failure?.message ?? null);
    });
    return publishing;
  }

  const allMrs = () => Object.values(workOf({ ...state, now: now() }).groups).flat().filter(({ mr }) => mr);
  const isGithub = (url) => url.startsWith("https://github.com/");

  /** The MR of a tapped row; the same one may stand in two lists. */
  const tapped = (rowId) => allMrs().find(({ id }) => id === rowId?.replace(/^top-/, ""));

  /** A tap on one of the menu items that hide an MR or return it. */
  function changeHidden(name, rowId) {
    const item = tapped(rowId);
    if (!item) return undefined;
    if (HIDE_ACTIONS[name]) hidden.hide(item, HIDE_ACTIONS[name]);
    else hidden.unhide(item);
    return publish();
  }

  async function refreshSettings() {
    try {
      const settings = await ghostex.settings();
      if (settings) {
        granted = settings.granted;
        preferences = readPreferences(settings.preferences);
        state.defaultMachine = preferences.defaultMachine;
        state.missing = Object.keys(PERMISSIONS).filter((permission) => !granted.has(permission)).map((permission) => PERMISSIONS[permission]);
        state.canOpen = granted.has("sessions.open");
        state.canStart = granted.has("agents.start");
        state.canCreate = may("cli", "exec");
        log.change("Не выданы разрешения", state.missing.join(", ") || null);
      }
      log.change("Настройки", null);
    } catch (error) {
      log.change("Настройки", `не прочитаны, беру значения по умолчанию: ${error.message}`);
    }
  }

  const refreshSessions = () =>
    once("sessions", async () => {
      await load("sessions", "Сессии", async () => ({ data: await ghostex.sessions() }));
      settleHanded();
      await publish();
    });

  /** What the sessions of this computer ask. Not a part of `refreshSessions`, which others wait for. */
  const refreshQuestions = () =>
    once("questions", async () => {
      const asking = may("cli", "exec") ? (state.sessions.data ?? []).filter((session) => pendingQuestions(session) > 0) : [];
      if (asking.length === 0 && state.questions.size === 0) return;
      state.questions = await questionsOf(new Map(asking.map((session) => [session.session, pendingQuestions(session)])));
      await publish();
    });

  const refreshProjects = () =>
    once("projects", async () => {
      await load("projects", "Проекты", async () => ({ data: await ghostex.projects() }));
      if (state.projects.data && may("exec")) state.repos = await readRepos(state.projects.data);
      await publish();
    });

  const refreshMachines = () =>
    once("machines", async () => {
      lastRun.machines = now();
      const read = may("cli", "exec") ? await readMachines(state.machines, state.network) : { machines: [], network: null };
      Object.assign(state, read);
      followHelpers();
      settleHanded();
      await publish();
    });

  /** Whether something there is about to change: work, a question that may be answered, a task just sent. */
  const machinesBusy = () =>
    state.machines.some(({ error, sessions }) => !error && sessions.some((session) => ["asks", "working"].includes(sessionStatus(session)))) ||
    [...handed.entries.values()].some(({ session, at }) => machineIdOf(session) && now() - at < MACHINES_START_MS);

  const denied = (...permissions) => Object.assign(new Error(`нет разрешений ${permissions.join(", ")}`), { status: 403 });

  const refreshGitlab = () =>
    once("gitlab", async () => {
      lastRun.gitlab = now();
      await load("gitlab", "GitLab", async () => {
        if (!may("exec", "network")) throw denied("exec", "network");
        if (gitlabHost !== preferences.gitlabHost) {
          gitlabHost = preferences.gitlabHost;
          Object.assign(state.gitlab, source());
          gitlab = makeGitlab(gitlabHost, (data, progress) => {
            state.gitlab.data = data;
            state.gitlab.progress = progress;
            // A redraw per MR is too much; a step of five shows it moves.
            if (progress.done % 5 === 0) publish();
          });
        }
        return gitlab.refresh();
      });
      if (state.gitlab.misses === 0) {
        hidden.settle(allMrs().filter(({ mr }) => !mr.github), (url) => !isGithub(url));
        settleHanded((url) => !isGithub(url));
      }
      await publish();
    });

  const refreshGithub = () =>
    once("github", async () => {
      lastRun.github = now();
      if (!preferences.github) {
        Object.assign(state.github, source());
        return publish();
      }
      await load("github", "GitHub", async () => {
        if (!may("exec", "network")) throw denied("exec", "network");
        if (!state.projects.data) throw Object.assign(new Error("список проектов не прочитан"), { status: 403 });
        return github.refresh(state.repos ?? []);
      });
      if (state.github.misses === 0) {
        hidden.settle(allMrs().filter(({ mr }) => mr.github), isGithub);
        settleHanded(isGithub);
      }
      await publish();
    });

  const settleHanded = (isOf = () => false) =>
    handed.settle({ items: allMrs(), isGone, isOf });

  /** Once the project is there with its coordinator, the MR is with that one and no longer with the session that prepared it. */
  function followHelpers() {
    for (const [url, { session: ref }] of handed.entries) {
      const machine = machineById(state, machineIdOf(ref));
      if (!machine || machine.error || !isHelper(machine.sessions.find(({ session }) => session === ref))) continue;
      const { projectId } = placeFor(url, machine, preferences.remoteFolder);
      const coordinator = projectId && coordinatorIn(projectId, machine.sessions);
      if (coordinator) handed.move(url, coordinator.session);
    }
  }

  /** Only a list that was just read proves that a session is gone; a computer without a connection proves nothing. */
  function isGone(ref) {
    const id = machineIdOf(ref);
    const { error, data, sessions = data } = (id ? machineById(state, id) : state.sessions) ?? {};
    return Boolean(sessions && !error && !sessions.some(({ session }) => session === ref));
  }

  const linkNote = (url) => `Сессию, которая займётся этим MR, свяжи с ним: ghostex link add ${url} --session <сессия>. Себя с ним не связывай.`;
  const coordinatorTitle = (url) => `Координатор ${pageRepo(url).split("/").at(-1)}`;

  /** Makes the checkout of the MR's repository a project with a coordinator that begins with the task. */
  async function createProject(item) {
    const { mr } = item;
    const folder = await checkouts.provide(mr.url, preferences.checkoutFolders);
    const { title, text } = offerOf(item);
    const task = `MR: ${mr.url}\n${text}\n${linkNote(mr.url)}`;
    const { session, problem } = await createCoordinator({ folder, title: coordinatorTitle(mr.url), goal: `${title}: ${mr.url}`, task });
    handed.add(mr.url, session);
    // A read that was already on its way may not know the project yet.
    for (let i = 0; i < 2 && !projectFor(mr.url, state.repos ?? []); i++) await Promise.all([refreshSessions(), refreshProjects()]);
    return { session, problem, done: "задача отправлена координатору" };
  }

  /** Has the project's main coordinator start a thread with the task, and links that thread to the MR. */
  async function startByCoordinator(item) {
    const { mr } = item;
    const coordinator = await mainCoordinator(projectFor(mr.url, state.repos ?? []));
    if (!coordinator) throw failure("У проекта больше нет координатора", "Обновите панель, тогда в меню будет новый чат");
    const { text, work } = offerOf(item);
    const task = `MR: ${mr.url}\nЭту работу запустил пользователь щелчком в расширении «Моя работа», координатор о ней заранее не знал: начни отчёт с этого. Дальше слова пользователя.\n${text}`;
    const { session, pending, problem } = await startThread({ coordinator, title: sessionTitle(item), work, task });
    return linkStarted(mr, { session, problem, done: pending ? "сессия создана, агент ещё загружается" : "сессия запущена" });
  }

  /**
   * Starts a chat of its own in the project and sends it the task. Not the `newAgent` action with a draft:
   * the phone app creates the session and leaves the draft on the server, so the chat opens empty.
   */
  async function startChat(item) {
    const { mr } = item;
    const { session, problem } = await startSession({ projectId: projectFor(mr.url, state.repos ?? []), title: sessionTitle(item), task: `MR: ${mr.url}\n${offerOf(item).text}` });
    return linkStarted(mr, { session, problem, done: "сессия запущена" });
  }

  const sessionTitle = (item) => {
    const { name } = offerOf(item);
    return `${name[0].toUpperCase()}${name.slice(1)} MR ${refOf(item.mr)}`;
  };

  /** Links a session that was just started here to its MR, so the row and the menu know it at once. */
  async function linkStarted(mr, { session, problem, done }) {
    const unlinked = await linkSession(mr.url, session).then(() => null, (cause) => Object.assign(failure("Сессия запущена, но не связана с MR", "Откройте её чат, панель не увидит её у этого MR"), { cause }));
    // Without the link only this mark keeps the menu from offering the same start as if nothing ran.
    if (unlinked || !state.links) handed.add(mr.url, session);
    // The same for the session.
    for (let i = 0; i < 2 && !state.sessions.data?.some((row) => row.session === session); i++) await refreshSessions();
    if (!unlinked && state.links) state.links = new Map([...state.links, [session, [mr.url]]]);
    changed.add(session);
    return { session, problem: problem ?? unlinked, done };
  }

  const placeOn = (item, machine) => placeFor(item.mr.url, machine, preferences.remoteFolder);
  const ledOn = ({ projectId }, machine) => Boolean(projectId && coordinatorIn(projectId, machine.sessions));

  /** The session that already prepares the project of this repository on that computer. */
  const helperFor = (url, machine) =>
    [...handed.entries]
      .filter(([other]) => pageRepo(other) === pageRepo(normalizeUrl(url)))
      .map(([, { session }]) => machine.sessions.find((row) => row.session === session))
      .find(isHelper);

  /**
   * Ghostex adds no projects on another computer: from here one can only start and message sessions. So a
   * session in a project that is open there clones the repository and creates the project with its coordinator.
   */
  async function prepareProject(item, machine, { folder }) {
    const { url } = item.mr;
    const known = helperFor(url, machine);
    if (known) throw Object.assign(failure(`Проект на ${machine.name} ещё не создан`, "Его создаёт эта сессия: посмотрите её чат или закройте её и повторите"), { session: known.session });
    const host = hostFor(folder, machine);
    if (!host) throw failure(`На ${machine.name} нет открытых проектов`, "Запускать не в чем: откройте там в Ghostex любой проект и повторите");
    const { title, text } = offerOf(item);
    const made = await startSession({
      computer: machine.id,
      projectId: host.split(":")[1],
      title: `Проект ${pageRepo(url).split("/").at(-1)}`,
      task: projectTask({ url, folder, clone: cloneUrl(url, machine), title: coordinatorTitle(url), goal: `${title}: ${url}`, task: [`MR: ${url}`, text, linkNote(url)].join("\n") }),
    });
    return { ...made, done: `создаётся проект на ${machine.name}` };
  }

  /**
   * Gives the MR to the main coordinator of its repository on another computer, creating the coordinator
   * and the project first.
   */
  async function startOnMachine(item, { id, name }) {
    const { mr } = item;
    // What is known may be minutes old, and a second coordinator is worse than a short wait.
    await refreshMachines();
    const machine = machineById(state, id);
    if (!machine || machine.error) throw failure(`Нет связи с ${name}`, "Ничего не создано, повторите, когда компьютер будет в сети");
    const place = placeOn(item, machine);
    if (place.taken) throw failure(`Папка занята: ${place.folder}`, `На ${machine.name} это проект с другим репозиторием, укажите другую папку в настройках`);
    if (!place.projectId && !place.folder) throw failure("Проект не создан", "Из адреса MR не получается имя папки");
    const settle = async ({ session, ...rest }) => {
      handed.add(mr.url, session);
      for (let i = 0; i < 2 && !allSessions(state).some((row) => row.session === session); i++) await refreshMachines();
      return { session, ...rest };
    };
    if (!place.projectId) return settle(await prepareProject(item, machine, place));
    const { title, text } = offerOf(item);
    // The project is there, but the repository is not in it yet.
    const clone = place.folder && `Начни с папки проекта ${place.folder}. Если в ней уже этот репозиторий, работай с ним; если она пуста, клонируй в неё ${cloneUrl(mr.url, machine)}; если в ней что-то другое, ничего не меняй и спроси меня.`;
    const request = {
      computer: machine.id,
      projectId: place.projectId.split(":")[1],
      title: coordinatorTitle(mr.url),
      task: [`MR: ${mr.url}`, clone, text, linkNote(mr.url)].filter(Boolean).join("\n"),
    };
    const led = ledOn(place, machine);
    const { session, waits, problem } = await (led ? sendToCoordinator(request) : createCoordinator({ ...request, goal: `${title}: ${mr.url}` }));
    return settle({ session, problem, done: `задача ${waits ? "ждёт, пока вы ответите координатору" : "отправлена координатору"} на ${machine.name}` });
  }

  const STARTS = {
    "start-project": { kind: "project", label: "Создание проекта", job: createProject },
    "start-thread": { kind: "thread", label: "Запуск у координатора", job: startByCoordinator },
    "start-chat": { kind: "chat", label: "Запуск в новом чате", job: startChat },
    "start-remote": { kind: "remote", label: "Запуск на другом компьютере", job: startOnMachine },
  };

  /** Why a tap is not followed: the second one of a double click, or one on a row that was out of date. */
  function refusal(item, kind, machine) {
    if (!item) return "строка устарела, этого MR в списках нет";
    const { url } = item.mr;
    const start = startStatus(item, { ...state, now: now() });
    if (start.running) return "уже выполняется";
    if (isStarted(start)) return "только что запускали";
    if (item.sessions.length > 0) return "у MR уже есть сессия";
    if (!offerOf(item)) return "состояние MR ещё неизвестно";
    if (kind === "remote") {
      if (!machine || machine.error) return "с этим компьютером нет связи";
      return isStarting(url, state.starts, machine.id) ? "координатор этого репозитория там уже создаётся" : null;
    }
    const project = projectFor(url, state.repos ?? []);
    if (kind === "thread") return hasCoordinator(project, state) ? null : "у проекта нет координатора";
    if (kind === "chat") return project ? null : "проекта этого репозитория больше нет";
    if (isStarting(url, state.starts)) return "проект этого репозитория уже создаётся";
    if (handed.entries.has(normalizeUrl(url))) return "задача уже у координатора";
    return project ? "проект уже есть" : null;
  }

  /** A tap on a menu item that starts work: the rows say so at once, then what came of it. */
  async function start({ kind, label, job }, rowId, machineId) {
    const item = tapped(rowId);
    const machine = kind === "remote" ? machineById(state, machineId) : undefined;
    const reason = refusal(item, kind, machine);
    if (reason) {
      log(`${label}: ${item?.id ?? "MR без строки"}: щелчок пропущен, ${reason}`);
      // What runs already is on the row; any other reason has to be said.
      if (!item || item.sessions.length > 0) return publish();
      const last = startStatus(item, { ...state, now: now() });
      if (!last.running && !isStarted(last)) state.starts.set(normalizeUrl(item.mr.url), { at: now(), title: "Не запущено", detail: `${reason[0].toUpperCase()}${reason.slice(1)}` });
      return publish();
    }
    log(`${label}: ${item.id}: начато`);
    const url = normalizeUrl(item.mr.url);
    const place = kind === "remote" ? placeOn(item, machine) : null;
    const creates = kind === "project" || (kind === "remote" && !ledOn(place, machine));
    state.starts.set(url, { running: kind, creates, clones: Boolean(place && !place.projectId), machine: machine?.id });
    publish();
    const [result] = await Promise.all([job(item, machine).catch((error) => ({ session: error.session, problem: error })), new Promise((resolve) => setTimeout(resolve, hold))]);
    const { session, problem, done } = result;
    // Before the menu offers anything again: something may have been created.
    if (problem) await Promise.all(machine ? [refreshMachines()] : [refreshSessions(), refreshProjects()]);
    log(`${label}: ${item.id}: ${problem ? `${problem.title ?? ""} ${problem.cause?.message ?? problem.message}` : done}${session ? `, сессия ${session}` : ""}`);
    const title = problem && (problem.title ?? "Запуск не удался");
    const detail = problem && (problem.title ? problem.message : shortReason(problem));
    state.starts.set(url, { at: now(), session, ...(problem ? { title, detail, unsure: problem.unsure } : { done }) });
    await publish();
    // Ghostex keeps a notification with a session of this computer: without one the result is only in the panel.
    if (!session || machineIdOf(session)) return undefined;
    const about = `${refOf(item.mr)}: ${offerOf(item).name}`;
    return notify({ title: problem ? title : kind === "project" ? "Координатор запущен" : "Сессия запущена", body: problem ? `${about}. ${detail}` : about, session })
      .catch((error) => log(`Уведомление: ${error.message}`));
  }

  const linksReadAt = new Map();
  // Sessions that changed since their links were last read: a new link also comes as a change.
  const changed = new Set();

  async function readLinksOf(refs) {
    if (!may("cli", "exec")) {
      state.links = null;
      log.change("Связи MR с сессиями", "нет разрешения cli, сессии показаны отдельно от MR");
      return;
    }
    for (const ref of refs) {
      linksReadAt.set(ref, now());
      changed.delete(ref);
    }
    const { found, failure } = await readSessionLinks(refs, readLinks);
    const known = new Set((state.sessions.data ?? []).map(({ session }) => session));
    for (const ref of linksReadAt.keys()) if (!known.has(ref)) linksReadAt.delete(ref);
    const kept = [...(state.links ?? [])].filter(([ref]) => known.has(ref));
    if (found.size > 0 || state.links) state.links = new Map([...kept, ...found]);
    log.change("Связи MR с сессиями", failure && `ghostex link list не сработал, новые связи не видны: ${failure.message}`);
  }

  const refreshLinks = () =>
    once("links", async () => {
      lastRun.links = now();
      await readLinksOf((state.sessions.data ?? []).map(({ session }) => session));
      settleHanded();
      await publish();
    });

  /** The links of the changed sessions, each at most once in a while. */
  const refreshChangedLinks = () =>
    once("links", async () => {
      const known = new Set((state.sessions.data ?? []).map(({ session }) => session));
      for (const ref of changed) if (!known.has(ref)) changed.delete(ref);
      const refs = [...changed].filter((ref) => now() - (linksReadAt.get(ref) ?? 0) >= LINKS_AGAIN_MS);
      if (refs.length === 0) return;
      await readLinksOf(refs);
      settleHanded();
      await publish();
    });

  async function refreshAll() {
    await refreshSettings();
    // Another computer may take long to answer, and nothing here waits for it.
    const machines = refreshMachines();
    await Promise.all([refreshSessions(), refreshProjects()]);
    await Promise.all([refreshLinks(), refreshQuestions(), refreshGitlab(), refreshGithub(), machines]);
  }

  /** Runs what is due; called every few seconds. */
  async function tick() {
    const every = preferences.gitlabMinutes * 60_000;
    const due = (name, period) => now() - lastRun[name] >= period;
    const jobs = [];
    if (due("gitlab", every)) {
      await refreshSettings();
      // Also covers events missed while the connection was down, and moves the ages on.
      jobs.push(refreshGitlab(), refreshSessions(), refreshProjects());
    }
    if (due("github", every * 2)) jobs.push(refreshGithub());
    if (due("machines", machinesBusy() ? MACHINES_BUSY_MS : every)) jobs.push(refreshMachines());
    if (due("links", LINKS_MS)) jobs.push(refreshLinks());
    else if (changed.size > 0) jobs.push(refreshChangedLinks());
    jobs.push(refreshQuestions());
    // The ages and what the panel says about a start change with time, without any event.
    if (state.starts.size > 0 || handed.entries.size > 0 || due("panel", AGES_MS)) jobs.push(publish());
    await Promise.all(jobs);
  }

  // Sessions change every second while agents work, and each read makes Ghostex build its whole list.
  let sessionsTimer = null;
  function sessionsSoon() {
    sessionsTimer ??= setTimeout(() => {
      sessionsTimer = null;
      refreshSessions().then(() => Promise.all([refreshChangedLinks(), refreshQuestions()]));
    }, SESSIONS_DELAY_MS);
  }

  /** Opens a session of another computer. The ref comes from a panel, so it is looked up first. */
  async function openRemote(ref) {
    const known = machineIdOf(ref) && (allSessions(state).some(({ session }) => session === ref) || [...handed.entries.values()].some(({ session }) => session === ref));
    if (!known) return log("Открыть сессию: щелчок пропущен, такой сессии нет");
    return openSession(ref).catch((error) => log(`Открыть сессию ${ref}: ${error.message}`));
  }

  let picking = Promise.resolve();
  /** A tap on a computer in the panel: the choice goes into the same setting that Ghostex shows. */
  function pickMachine(id) {
    picking = picking.then(async () => {
      const value = id === THIS_COMPUTER ? "" : settingFor(id, state);
      if (value === undefined) return log("Где запускать: щелчок пропущен, такого компьютера нет");
      try {
        await saveSetting("defaultMachine", value);
        state.pickFailed = false;
        state.defaultMachine = value;
        log(`Где запускать: выбран ${value ? `компьютер ${id}` : "этот компьютер"}`);
        await refreshSettings();
      } catch (error) {
        state.pickFailed = true;
        log(`Где запускать: выбор не сохранён: ${error.message}`);
      }
      return publish();
    });
    return picking;
  }

  const stop = () => clearTimeout(sessionsTimer);

  function onEvent(event) {
    if (event.type === "sessionsChanged" || event.type === "lagged") {
      for (const ref of event.sessions ?? []) changed.add(ref);
      return sessionsSoon();
    }
    if (event.type === "projectsChanged") return refreshProjects();
    if (event.type === "panelAction" && event.name === "refresh") return refreshAll();
    if (event.type === "panelAction" && event.name in HIDE_ACTIONS) return changeHidden(event.name, event.itemId);
    if (event.type === "panelAction" && event.name in STARTS) return start(STARTS[event.name], event.itemId, event.data);
    if (event.type === "panelAction" && event.name === "set-machine") return pickMachine(event.data);
    if (event.type === "panelAction" && event.name === "check-machine") return refreshSettings().then(refreshMachines);
    if (event.type === "panelAction" && event.name === "open-remote") return openRemote(event.data);
    return undefined;
  }

  return { state, refreshAll, refreshGitlab, refreshGithub, refreshSessions, refreshMachines, refreshLinks, tick, onEvent, publish, stop };
}
