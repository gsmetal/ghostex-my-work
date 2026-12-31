// The Ghostex extension API (this extension's own token) and the session links of the CLI.
import { failure, limit, run } from "./run.mjs";

export function createGhostex({ url = process.env.GHOSTEX_API_URL, token = process.env.GHOSTEX_API_TOKEN } = {}) {
  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };

  async function call(method, path, body) {
    const response = await fetch(`${url}${path}`, {
      method,
      headers: { ...headers, "x-gxserver-protocol-version": "1" },
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
    const answer = await response.json().catch(() => ({}));
    if (!response.ok || answer.ok === false) {
      throw Object.assign(new Error(answer.message ?? `Ghostex ответил ${response.status}`), { status: response.status });
    }
    return answer;
  }

  return {
    projects: async () => (await call("GET", "/api/ext/v1/projects")).projects,
    sessions: async () => (await call("GET", "/api/ext/v1/sessions")).sessions,
    putPanel: (document, surface) => call("PUT", `/api/ext/v1/panel?surface=${surface}`, { document }),

    /** This extension's own settings and the permissions the user ticked, or null when unreadable. */
    async settings() {
      const answer = await call("POST", "/api/listExtensions", { params: {}, protocolVersion: 1 });
      const state = (answer.result ?? answer).extensions?.[0]?.state;
      return state ? { preferences: state.preferences ?? {}, granted: new Set(state.grantedPermissions ?? []) } : null;
    },

    /** Follows the server-sent events until the connection ends. */
    async follow(onEvent) {
      const response = await fetch(`${url}/api/ext/v1/events`, { headers });
      if (!response.ok) throw new Error(`события: Ghostex ответил ${response.status}`);
      const decoder = new TextDecoder();
      let buffer = "";
      for await (const chunk of response.body) {
        buffer += decoder.decode(chunk, { stream: true });
        let end;
        while ((end = buffer.indexOf("\n\n")) !== -1) {
          const data = buffer.slice(0, end).split("\n").find((line) => line.startsWith("data: "));
          buffer = buffer.slice(end + 2);
          if (data) onEvent(JSON.parse(data.slice(6)));
        }
      }
    },
  };
}

/** The name in the manifest: the id of this extension and of its side panel view. */
export const EXTENSION = "ghostex-my-work";

export const normalizeUrl = (url) => url.replace(/[?#].*$/, "").replace(/\/+$/, "").toLowerCase();

/** With --json Ghostex prints a refusal as `{ "ok": false, "error": "…" }` to stdout and leaves stderr empty. */
function withReason(error) {
  try {
    const { error: reason } = JSON.parse(error.stdout);
    if (typeof reason === "string" && reason) error.message = reason.replace(/\s+/g, " ").trim();
  } catch {
    // Not an answer of Ghostex: the message says what the program itself did.
  }
  return error;
}

const cli = async (args, timeout = 15_000) =>
  JSON.parse(await run("ghostex", [...args, "--json"], { timeout }).catch((error) => { throw withReason(error); }));
const cliLinks = (ref) => cli(["link", "list", "--session", ref]);

/** The ref of a session; one on another computer keeps the id of that computer. */
const refOf = ({ projectId, sessionId }, computer) => [computer, projectId, sessionId].filter(Boolean).join(":");
/** "Created thread S0n:Pdemo:Gnew, but …", also without a word for the kind: the session exists, and a retry would make a second one. */
function madeIn(error, computer) {
  const ref = /(?:Created|Started) (?:\w+ )?\S*?([\w-]+:[\w-]+), but/.exec(error.message)?.[1];
  return ref && computer ? `${computer}:${ref}` : ref;
}
function refusalOf(error) {
  if (error.code === "ENOENT") return "программа ghostex не найдена";
  const { message } = error;
  if (/No thread started: every/.test(message)) return "У всех аккаунтов агента исчерпан лимит";
  if (/can't use \/?\S+.* on another computer|Agents on another computer can't use/.test(message)) return "Ghostex не разрешает расширениям делать это на другом компьютере";
  if (/^Command failed/.test(message)) return "Ghostex отказал и не назвал причину";
  // Its own words, in English, say more than a place to look for them. The panel shows them in full.
  return `Ghostex отказал: ${message}`;
}

/**
 * Creates a coordinator in the project, or in the folder after adding it as a project, and sends it
 * its task; on another computer when `computer` is its id. Resolves to the session ref and, when only
 * a part worked, to what is left to the user.
 */
export async function createCoordinator({ computer, projectId, folder, title, goal, task }, timeout = 120_000) {
  try {
    const where = [...(computer ? ["--computer", computer] : []), ...(projectId ? ["--project-id", projectId] : ["--path", folder])];
    const { session, roleError } = await cli(["coordinator", "create", ...where, "--title", title, "--goal", goal, "--task", task, "--start"], timeout);
    return {
      session: refOf(session, computer),
      problem: roleError ? failure("Координатор создан без задачи", "Ghostex не передал ему первое сообщение, напишите задачу сами") : null,
    };
  } catch (error) {
    const session = madeIn(error, computer);
    if (session) return { session, problem: Object.assign(failure("Координатор создан, но агент не запустился", "Откройте его чат, чтобы запустить агента"), { cause: error }) };
    const reason = error.timedOut ? "Ghostex не ответил за две минуты. Сначала проверьте, не появился ли координатор" : refusalOf(error);
    throw Object.assign(failure("Координатор не создан", reason), { cause: error, unsure: error.timedOut });
  }
}

/**
 * Gives the task to the main coordinator of a project on another computer; Ghostex creates one when
 * it has just gone. The message goes as the user's own, which it is: a click on a menu item. Ghostex
 * takes no other sender here, since this server is not a session.
 */
export async function sendToCoordinator({ computer, projectId, title, task }, timeout = 120_000) {
  try {
    const answer = await cli(["agents", "send", "--as-user", "--main-coordinator", "--computer", computer, "--project-id", projectId, "--if-none", "create", "--title", title, task], timeout);
    const { globalRef } = answer.recipient ?? answer.session ?? answer.mainCoordinator ?? answer;
    return { session: globalRef, waits: answer.queuedReason === "waitingForAnswer", problem: null };
  } catch (error) {
    const session = madeIn(error, computer);
    if (session) return { session, problem: Object.assign(failure("Координатор создан, но агент не запустился", "Откройте его чат, чтобы запустить агента"), { cause: error }) };
    const unsure = error.timedOut || /is uncertain/.test(error.message);
    const reason = unsure ? "Ghostex не подтвердил доставку. Сначала проверьте чат координатора" : refusalOf(error);
    throw Object.assign(failure("Задача не отправлена", reason), { cause: error, unsure });
  }
}

/** The agent that new chats start with here by the user's settings; null when none is picked there. */
const defaultAgent = () => cli(["settings", "get", "defaultAgentId"]).then(({ current }) => current || null, () => null);

/**
 * Starts an ordinary session in a project with its task, on another computer when `computer` is its id.
 * The agent is the user's default one, known only for this computer, else Claude, else the first there.
 * Resolves like `createCoordinator`. The task goes separately: `agents create --task` signs it with the
 * calling session, and this server is none.
 */
export async function startSession({ computer, projectId, title, task }, timeout = 120_000) {
  const on = computer ? ["--computer", computer] : [];
  let created;
  // The API of this computer names its sessions without the computer.
  let ref;
  try {
    const [{ agents = [] }, preferred] = await Promise.all([cli(["agents", "types", ...on]), computer ? null : defaultAgent()]);
    const agent = [preferred, "claude"].map((id) => agents.find(({ agentId }) => agentId === id)).find(Boolean) ?? agents[0];
    if (!agent) throw Object.assign(failure("Сессия не создана", `На ${computer ? "том" : "этом"} компьютере не настроен ни один агент`), { final: true });
    const { globalRef, session } = await cli(["agents", "create", agent.agentId, ...on, "--project-id", projectId, "--title", title], timeout);
    created = globalRef ?? session.globalRef ?? refOf(session, computer);
    ref = computer ? created : refOf(session);
  } catch (error) {
    if (error.final) throw error;
    const session = madeIn(error, computer);
    if (session) return { session, problem: Object.assign(failure("Сессия создана, но агент не запустился", "Закройте её и запустите ещё раз"), { cause: error }) };
    const reason = error.timedOut ? "Ghostex не ответил за две минуты. Сначала проверьте, не появилась ли сессия" : refusalOf(error);
    throw Object.assign(failure("Сессия не создана", reason), { cause: error, unsure: error.timedOut });
  }
  try {
    // The user's own message, like in `sendToCoordinator`. Ghostex types it once the agent is up.
    await cli(["agents", "send", "--as-user", created, task], timeout);
    return { session: ref, problem: null };
  } catch (error) {
    const problem = error.timedOut || /uncertain/.test(error.message)
      ? failure("Сессия создана, но задача могла не дойти", "Откройте её чат и проверьте")
      : failure("Сессия создана, но задача не дошла", `Закройте её и запустите ещё раз. ${refusalOf(error)}`);
    return { session: ref, problem: Object.assign(problem, { cause: error }) };
  }
}

/** This computer and the others Ghostex is connected to now. */
export async function listComputers() {
  const { thisComputer, computers = [] } = await cli(["computers"]);
  return { thisComputer, computers };
}
export const listInventory = (computer) => cli(["sessions", "--computer", computer, "--full"]);

/** Writes one of this extension's own settings: its token may only read them. Quoted, or "42" would become a number. */
export const saveSetting = (name, value) => cli(["extensions", "state", EXTENSION, "--set", `preferences.${name}=${JSON.stringify(value)}`]);

/** Brings Ghostex forward with a session of another computer: `focusSession` knows only this one's. */
export const openSession = (ref) => run("ghostex", [`ghostex://session/${ref}`], { timeout: 15_000 });

/** The coordinator that gets new work of this project: the main one, else the first; null without any. */
export async function mainCoordinator(projectId) {
  const { coordinators } = await cli(["coordinator", "list", "--project-id", projectId]);
  const usable = coordinators.filter((row) => row.projectId === projectId && row.lifecycleState !== "stopped");
  const found = usable.find(({ isMainCoordinator }) => isMainCoordinator) ?? usable[0];
  return found ? { ref: found.globalRef, session: refOf(found) } : null;
}

/**
 * Starts a thread of this coordinator with its task. Ghostex waits up to a minute for the agent to
 * take the task; `pending` means it hasn't yet, and Ghostex goes on by itself.
 */
export async function startThread({ coordinator, title, work, task }, timeout = 180_000) {
  try {
    const { status, thread } = await cli(["coordinator", "start-thread", "--coordinator", coordinator.ref, "--title", title, "--work", work, "--task", task], timeout);
    return { session: refOf(thread), pending: status !== "started", problem: null };
  } catch (error) {
    const session = madeIn(error);
    if (session) {
      const asleep = /agent did not start/.test(error.message);
      const problem = asleep ? failure("Сессия создана, но агент не запустился", "Откройте её чат, чтобы запустить агента") : failure("Сессия создана, но задача не дошла", "Откройте её чат и передайте задачу сами");
      return { session, pending: false, problem: Object.assign(problem, { cause: error }) };
    }
    // A coordinator with launch rules of its own: which one fits is read by meaning, not by a program.
    if (/coordinator panel show/.test(error.message)) {
      throw Object.assign(failure("У координатора свои правила запуска", "Панель не может выбрать между ними, поручите работу ему самому"), { cause: error, session: coordinator.session });
    }
    const reason = error.timedOut ? "Ghostex не ответил за три минуты. Сначала проверьте, не появилась ли сессия у координатора" : refusalOf(error);
    throw Object.assign(failure("Сессия не запущена", reason), { cause: error, unsure: error.timedOut });
  }
}

export const linkSession = (url, session) => cli(["link", "add", url, "--session", session]);

/** A row under the bell in the title bar; a click on it opens the session. */
export const notify = ({ title, body, session }) => cli(["notify", "--title", title, "--body", body, "--session-id", session]);

/** Those of these questions of a session that exist, open or not. Ghostex refuses for a session of another computer. */
export async function readQuestions(ref, tags) {
  try {
    return (await cli(["question", "show", tags.join("."), "--session", ref])).questions ?? [];
  } catch (error) {
    if (/^Ghostex has nothing tagged/.test(error.message)) return [];
    throw error;
  }
}

/** The MR addresses a session is linked to by itself, not through a thread of its. */
export const pullUrls = (links) => (links?.items ?? []).filter(({ kind, source, url }) => kind === "pullRequest" && source !== "thread" && url).map(({ url }) => url);

/** Session ref -> MR addresses, for the sessions that could be read; `failure` is the last error. */
export async function readSessionLinks(refs, readLinks = cliLinks) {
  const slot = limit(2);
  const found = new Map();
  let failure = null;
  await Promise.all(
    refs.map((ref) =>
      slot(async () => {
        // The CLI failed before anything was read: it will fail for the rest too.
        if (failure && found.size === 0) return;
        try {
          const { links } = await readLinks(ref);
          found.set(ref, pullUrls(links));
        } catch (error) {
          failure = error;
        }
      }),
    ),
  );
  return { found, failure };
}
