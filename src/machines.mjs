// The other computers connected in Ghostex. The extension API knows only this one, so their projects
// and sessions come from the CLI, and their refs keep the computer's id in front ("S0h:P1:G1"): two
// computers may have the same project and session ids.
import { posix } from "node:path";
import { listComputers, listInventory, pullUrls } from "./ghostex.mjs";
import { questionsInPanel } from "./questions.mjs";
import { pageRepo, projectFor, remoteRepo } from "./repos.mjs";
import { shortReason } from "./run.mjs";

const REF = /^([\w-]+):[\w-]+:[\w-]+$/;

/** The id of the other computer a session ref names, or null for a session of this one. */
export const machineIdOf = (ref) => REF.exec(ref ?? "")?.[1] ?? null;

export const machineById = (state, id) => (state.machines ?? []).find((machine) => machine.id === id);

/** The sessions of this computer and of the others. */
export const allSessions = (state) => [...(state.sessions.data ?? []), ...(state.machines ?? []).flatMap(({ sessions }) => sessions)];

/** Session ref -> MR addresses, for the sessions of all computers. */
export const allLinks = (state) => new Map([...(state.links ?? []), ...(state.machines ?? []).flatMap(({ links }) => [...links])]);

/** The same fields as the sessions of the extension API have. */
function toSession(id, row) {
  const role = ["coordinator", "thread"].includes(row.coordinatorRole) ? row.coordinatorRole : "session";
  return {
    session: `${id}:${row.projectId}:${row.sessionId}`,
    projectId: `${id}:${row.projectId}`,
    sessionId: row.sessionId,
    machine: id,
    title: row.displayTitle || row.title || "",
    role,
    coordinator: role === "thread" && row.coordinatorSessionId ? `${id}:${row.coordinatorProjectId}:${row.coordinatorSessionId}` : null,
    activity: row.activity,
    lifecycleState: row.lifecycleState,
    awaitingAnswer: row.awaitingAnswer === true,
    awaitingApproval: row.awaitingApproval === true,
    pendingQuestionCount: row.pendingQuestionCount ?? 0,
    lastActiveAt: row.lastActiveAt,
    work: null,
  };
}

/** `origin` may hold credentials: it is only compared and never shown. */
function toProject(id, { projectId, name, path = "", gitRemoteOriginUrl, gitRepositoryRootPath, isNoProject }) {
  const origin = gitRemoteOriginUrl ?? "";
  return {
    projectId: `${id}:${projectId}`,
    title: name || posix.basename(path) || "Проект без названия",
    path: path.replace(/(?<=.)\/+$/, ""),
    origin,
    repo: remoteRepo(origin),
    kind: gitRepositoryRootPath && gitRepositoryRootPath !== path ? "inside" : "main",
    empty: !origin && !isNoProject,
    noProject: Boolean(isNoProject),
  };
}

function toMachine({ serverId: id, name }, { projects = [], sessions = [], extensionPanels }) {
  const agents = sessions.filter(({ agentId, isDraft }) => agentId && !isDraft);
  return {
    id,
    name: name || id,
    projects: projects.filter(({ pathState }) => !pathState || pathState === "available").map((project) => toProject(id, project)),
    sessions: agents.map((session) => toSession(id, session)),
    links: new Map(agents.map((session) => [`${id}:${session.projectId}:${session.sessionId}`, pullUrls(session.links)])),
    questions: new Map(agents.map(({ projectId, sessionId }) => [`${id}:${projectId}:${sessionId}`, questionsInPanel(extensionPanels, sessionId)])),
  };
}

const NO_CONNECTION = "нет связи";
const NOTHING = { projects: [], sessions: [], links: new Map(), questions: new Map(), okAt: null };
const reasonOf = (error) => (error.timedOut || /connect/i.test(error.message) ? NO_CONNECTION : shortReason(error));

/**
 * Reads every connected computer. One that doesn't answer or has left the list keeps its last data and
 * gets an `error`; one whose Agent access is off is left out of `machines`. `network` says what the list
 * itself was: this computer and those left out, or `failed` while it was never read. `log.change` gets
 * each failure once.
 */
export function createMachines({ computers = listComputers, inventory = listInventory, log, now = Date.now }) {
  return async function readMachines(previous = [], network = null) {
    let listed;
    let self;
    try {
      ({ computers: listed, thisComputer: self } = await computers());
      log.change("Другие компьютеры", null);
    } catch (error) {
      log.change("Другие компьютеры", `список не прочитан: ${error.message}`);
      return { machines: previous, network: network ?? { failed: true } };
    }
    const isOpen = ({ agentAccess, waitingForApproval }) => agentAccess && !waitingForApproval;
    const read = await Promise.all(
      listed.filter(isOpen).map(async (computer) => {
        const { serverId: id, name } = computer;
        try {
          const machine = { ...toMachine(computer, await inventory(id)), okAt: now(), error: null };
          log.change(`Компьютер ${id}`, null);
          return machine;
        } catch (error) {
          log.change(`Компьютер ${id}`, error.message);
          return { ...NOTHING, ...previous.find((machine) => machine.id === id), id, name: name || id, error: reasonOf(error) };
        }
      }),
    );
    // Ghostex lists only the computers it is connected to now.
    const gone = previous.filter(({ id }) => !listed.some(({ serverId }) => serverId === id)).map((machine) => ({ ...machine, error: NO_CONNECTION }));
    return {
      machines: [...read, ...gone].sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id)),
      network: {
        self: self && { id: self.serverId, name: self.name || self.serverId },
        closed: listed.filter((computer) => !isOpen(computer)).map(({ serverId: id, name, waitingForApproval }) => ({ id, name: name || id, waits: Boolean(waitingForApproval) })),
      },
    };
  };
}

const fold = (text) => String(text ?? "").replace(/\s+/g, " ").trim().toLowerCase();

/** The computers the setting may name. An id counts before a name: a name may be there twice. */
function computersNamed(wanted, { machines = [], network }) {
  const all = [...(network?.self ? [{ ...network.self, self: true }] : []), ...machines, ...(network?.closed ?? []).map((computer) => ({ ...computer, closed: true }))];
  const exact = all.find(({ id }) => id === wanted.trim());
  return exact ? [exact] : all.filter(({ id, name }) => [id, name].some((value) => fold(value) === fold(wanted)));
}

/**
 * Where new sessions go by the setting: null for this computer, else `name` with the `machine`, or with
 * a `problem` that keeps it from being used. With neither, the computers are not read yet.
 */
export function targetOf(state) {
  const { defaultMachine: wanted = "", network, canCreate } = state;
  if (!wanted) return null;
  const refuse = (problem, short, hint, name = wanted) => ({ name, problem, short, hint });
  if (!canCreate) return refuse("Другие компьютеры недоступны", "нет разрешений", "Нужны разрешения Ghostex CLI и System commands");
  if (!network) return { name: wanted };
  if (network.failed) return refuse("Список компьютеров не прочитан", "список не прочитан", "Подробности в журнале");
  const [found, ...others] = computersNamed(wanted, state);
  if (!found) return refuse(`Компьютер ${wanted} не найден`, "не найден", "Среди подключённых его нет: проверьте связь и имя или выберите другой внизу панели");
  if (others.length > 0) return refuse(`Имя ${wanted} у нескольких компьютеров`, "имя не одно", `Выберите нужный внизу панели или укажите ID: ${[found, ...others].map(({ id }) => id).join(", ")}`);
  if (found.self) return null;
  const { name, error } = found;
  if (found.closed) return found.waits ? refuse(`${name} ждёт одобрения`, "ждёт одобрения", "Одобрите связь с ним в Ghostex", name) : refuse(`Для ${name} выключен Agent access`, "нет доступа", "Включить: Settings > Devices", name);
  // Such a computer has a row of its own about the error.
  if (error) return { ...refuse(error === NO_CONNECTION ? `Нет связи с ${name}` : `${name}: ${error}`, error, "", name), machine: found };
  return { name, machine: found };
}

/** What to write into the setting for this computer: its name, or its id where the name is not enough. */
export function settingFor(id, state) {
  const machine = machineById(state, id);
  if (!machine) return undefined;
  const [found, ...others] = computersNamed(machine.name, state);
  return found.id === id && others.length === 0 ? machine.name.trim() : id;
}

const isCoordinator = ({ role, lifecycleState }) => role === "coordinator" && lifecycleState !== "stopped";
export const coordinatorIn = (projectId, sessions) => sessions.find((session) => session.projectId === projectId && isCoordinator(session));

// A home folder is no place for clones, even when a repository lies right in it.
const HOME = /^\/(?:root|(?:home|Users)\/[^/]+)?$/;

/** The folder for a new project: the one that holds most repositories there, or the one in the settings. */
export function folderFor(url, { projects }, setting = "") {
  const repo = pageRepo(url);
  const name = repo?.split("/").at(-1);
  // It becomes a path and a part of a task for an agent.
  if (!name || !/^\w[\w.+-]*$/.test(name)) return null;
  if (setting) return `${setting}/${name}`;
  const parentsOf = (list) => list.map(({ path }) => posix.dirname(path)).filter((parent) => parent.startsWith("/") && !HOME.test(parent));
  const cloned = projects.filter((project) => project.repo && project.kind === "main");
  const sameHost = parentsOf(cloned.filter((project) => project.repo.split("/")[0] === repo.split("/")[0]));
  const parents = sameHost.length > 0 ? sameHost : parentsOf(cloned);
  const count = (parent) => parents.filter((other) => other === parent).length;
  const [best] = [...new Set(parents)].sort((a, b) => count(b) - count(a));
  return `${best ?? "~/projects"}/${name}`;
}

const samePath = (path, folder) => (folder.startsWith("~/") ? path.endsWith(folder.slice(1)) : path === folder);

/**
 * Where this computer would do the work of an MR: `project` is the one with its repository, with a
 * coordinator when several have it, or null; `folder` is set while the repository has to be put there.
 */
export function placeFor(url, machine, setting) {
  const repos = machine.projects.filter(({ repo }) => repo);
  const led = repos.filter(({ projectId }) => coordinatorIn(projectId, machine.sessions));
  const found = projectFor(url, led) ?? projectFor(url, repos);
  if (found) return { projectId: found, folder: null, taken: false };
  const folder = folderFor(url, machine, setting);
  const there = folder && machine.projects.find(({ path }) => samePath(path, folder));
  // A project this extension made has no remote until its coordinator has cloned the repository.
  return { projectId: there?.empty ? there.projectId : null, folder, taken: Boolean(there && !there.empty) };
}

/**
 * The project of that computer to start a session in that puts the repository into `folder`: the nearest
 * one around the folder, else one of a neighbouring repository, else any. Null when nothing is open there.
 */
export function hostFor(folder, { projects }) {
  const around = projects.filter(({ path, noProject }) => !noProject && folder.startsWith(`${path}/`)).sort((a, b) => b.path.length - a.path.length);
  const repos = projects.filter(({ repo, kind }) => repo && kind === "main");
  const found = around[0] ?? repos.find(({ path }) => posix.dirname(path) === posix.dirname(folder)) ?? repos[0] ?? projects.find(({ noProject }) => noProject) ?? projects[0];
  return found?.projectId ?? null;
}

/** The session that prepares the project of an MR there, not a coordinator or a thread of one. */
export const isHelper = (session) => session?.role === "session" && Boolean(session.machine);

const PREFIX = /^(?:ssh:\/\/(?:[\w.-]+@)?[\w.-]+(?::\d+)?\/|(?:[\w.-]+@)[\w.-]+:)/;

/** The clone address, by SSH when that computer already uses it for this host. */
export function cloneUrl(url, { projects }) {
  const [host, ...path] = pageRepo(url).split("/");
  const known = projects.find(({ repo, origin }) => repo?.split("/")[0] === host && PREFIX.test(origin));
  return `${known ? PREFIX.exec(known.origin)[0] : `https://${host}/`}${path.join("/")}.git`;
}

/** One shell word; a leading "~/" stays outside the quotes, where the shell still expands it. */
const quoted = (text) => (text.startsWith("~/") ? `~/${quoted(text.slice(2))}` : `'${text.replaceAll("'", "'\\''")}'`);

/** The task of the session that makes the repository a project there; `task` is for the new coordinator. */
export const projectTask = ({ url, folder, clone, title, goal, task }) => `Подготовь проект Ghostex для MR ${url} и передай работу его координатору. Сам MR не разбирай.
1. Папка проекта: ${folder}. Если в ней уже этот репозиторий (проверь git remote), работай с ним. Если папки нет или она пуста, выполни: git clone ${quoted(clone)} ${quoted(folder)}. Если в ней что-то другое, ничего не меняй и спроси меня.
2. Когда репозиторий на месте, выполни один раз эту команду, ничего в ней не меняя. Она добавит папку как проект и отправит координатору задачу:
ghostex coordinator create --path ${quoted(folder)} --title ${quoted(title)} --goal ${quoted(goal)} --start --task ${quoted(task)}
3. Других папок, worktree и проектов не создавай. Если что-то не получилось, напиши причину и спроси меня, что делать.`;
