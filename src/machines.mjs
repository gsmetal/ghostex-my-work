// The other computers connected in Ghostex. The extension API knows only this one, so their projects
// and sessions come from the CLI, and their refs keep the computer's id in front ("S0h:P1:G1"): two
// computers may have the same project and session ids.
import { posix } from "node:path";
import { listComputers, listInventory, pullUrls } from "./ghostex.mjs";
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
  };
}

function toMachine({ serverId: id, name }, { projects = [], sessions = [] }) {
  const agents = sessions.filter(({ agentId, isDraft }) => agentId && !isDraft);
  return {
    id,
    name: name || id,
    projects: projects.filter(({ pathState }) => !pathState || pathState === "available").map((project) => toProject(id, project)),
    sessions: agents.map((session) => toSession(id, session)),
    links: new Map(agents.map((session) => [`${id}:${session.projectId}:${session.sessionId}`, pullUrls(session.links)])),
  };
}

const NO_CONNECTION = "нет связи";
const NOTHING = { projects: [], sessions: [], links: new Map(), okAt: null };
const reasonOf = (error) => (error.timedOut || /connect/i.test(error.message) ? NO_CONNECTION : shortReason(error));

/**
 * Reads every connected computer. One that doesn't answer or has left the list keeps its last data and
 * gets an `error`; one whose Agent access is off is left out. `log.change` gets each failure once.
 */
export function createMachines({ computers = listComputers, inventory = listInventory, log, now = Date.now }) {
  return async function readMachines(previous = []) {
    let listed;
    try {
      listed = await computers();
      log.change("Другие компьютеры", null);
    } catch (error) {
      log.change("Другие компьютеры", `список не прочитан: ${error.message}`);
      return previous;
    }
    const read = await Promise.all(
      listed.filter(({ agentAccess, waitingForApproval }) => agentAccess && !waitingForApproval).map(async (computer) => {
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
    return [...read, ...gone].sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  };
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

const PREFIX = /^(?:ssh:\/\/(?:[\w.-]+@)?[\w.-]+(?::\d+)?\/|(?:[\w.-]+@)[\w.-]+:)/;

/** The clone address, by SSH when that computer already uses it for this host. */
export function cloneUrl(url, { projects }) {
  const [host, ...path] = pageRepo(url).split("/");
  const known = projects.find(({ repo, origin }) => repo?.split("/")[0] === host && PREFIX.test(origin));
  return `${known ? PREFIX.exec(known.origin)[0] : `https://${host}/`}${path.join("/")}.git`;
}
