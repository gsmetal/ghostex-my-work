// Child processes, a concurrency limit, the log file and short error reasons.
import { execFile } from "node:child_process";
import { appendFileSync, mkdirSync, renameSync, statSync } from "node:fs";
import { join } from "node:path";

const LOG_MAX_BYTES = 512 * 1024;
const SECRET = /\b(?:glpat-|gh[opsu]_|github_pat_|gxs_)[A-Za-z0-9_.-]+/g;

/** Ghostex discards an extension's stdout, so the log is a file in the extension's data folder. */
export function createLog(dir = process.env.GHOSTEX_EXTENSION_DATA_DIR) {
  const file = dir ? join(dir, "my-work.log") : null;
  if (dir) mkdirSync(dir, { recursive: true });
  const last = new Map();
  const write = (message) => {
    const line = `${new Date().toISOString()} ${String(message).replace(SECRET, "***").replace(/\s+/g, " ").trim()}\n`;
    process.stdout.write(line);
    if (!file) return;
    try {
      if ((statSync(file, { throwIfNoEntry: false })?.size ?? 0) > LOG_MAX_BYTES) renameSync(file, `${file}.1`);
      appendFileSync(file, line);
    } catch {
      // A full disk must not stop the panel.
    }
  };
  /** Writes only when the message for this subject changed, so a lasting failure is one line. */
  write.change = (subject, message) => {
    if (last.get(subject) === message) return;
    last.set(subject, message);
    if (message) write(`${subject}: ${message}`);
  };
  return write;
}

// The extension's API token is for this process only: no child needs it.
function childEnv(extra) {
  const env = { ...process.env, ...extra };
  for (const key of Object.keys(env)) if (key.startsWith("GHOSTEX_API_")) delete env[key];
  return env;
}

/** Runs a program without a shell and resolves to its stdout. */
export function run(command, args, { env = {}, timeout = 25_000 } = {}) {
  return new Promise((resolve, reject) => {
    execFile(command, args, { env: childEnv(env), timeout, maxBuffer: 64 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (!error) return resolve(stdout);
      const text = stderr.replace(/\s+/g, " ").replace(/^ ?ERROR /, "").trim();
      reject(Object.assign(new Error(text || error.message), { command, code: error.code, timedOut: error.killed === true, stdout }));
    });
  });
}

/** Runs at most `n` jobs at once. */
export function limit(n) {
  let active = 0;
  const waiting = [];
  const next = () => {
    if (active >= n || waiting.length === 0) return;
    active++;
    const { job, resolve, reject } = waiting.shift();
    Promise.resolve().then(job).then(resolve, reject).finally(() => {
      active--;
      next();
    });
  };
  return (job) =>
    new Promise((resolve, reject) => {
      waiting.push({ job, resolve, reject });
      next();
    });
}

const NETWORK = /dial tcp|proxyconnect|error connecting to|lookup |no such host|timeout|connection re|TLS|unexpected EOF/i;

/** Tries once more after a network failure: one lost DNS answer is not "no network". */
export async function retryNetwork(job, pause = 1500) {
  try {
    return await job();
  } catch (error) {
    if (!isNetworkFailure(error)) throw error;
    await new Promise((resolve) => setTimeout(resolve, pause));
    return job();
  }
}

const LOGIN = { glab: "glab auth login", gh: "gh auth login" };

/** Whether the whole source is unusable, so asking for more of it now is pointless. */
export function isSourceDown(error) {
  return error.code === "ENOENT" || isNetworkFailure(error) || /HTTP (?:401|429|5\d\d)|auth login/i.test(error.message);
}

/** Whether the network failed, not the server's answer: such a failure often passes by the next poll. */
export const isNetworkFailure = (error) => Boolean(error.timedOut || NETWORK.test(error.message));

/** An error in the two lines that the panel shows. */
export const failure = (title, detail) => Object.assign(new Error(detail), { title });

/** A short Russian reason for the panel; the full text goes to the log. */
export function shortReason(error) {
  const text = error.message ?? "";
  if (error.code === "ENOENT") return `программа ${error.command} не найдена`;
  if (/HTTP 401|auth login|not logged|Bad credentials/i.test(text)) return `истёк вход, выполните ${LOGIN[error.command] ?? "вход"}`;
  if (/HTTP 429|rate limit/i.test(text)) return "превышен лимит запросов";
  // A name that wasn't resolved is this computer's network, though Go also calls it a timeout.
  if (/dial tcp: lookup /i.test(text)) return "нет сети";
  if (error.timedOut || /timeout|deadline exceeded/i.test(text)) return "сервер не ответил вовремя";
  if (NETWORK.test(text)) return "нет сети";
  const status = /HTTP (\d{3})/.exec(text)?.[1];
  if (status === "403") return "нет доступа";
  return status ? `сервер ответил ошибкой ${status}` : "запрос не удался, подробности в журнале";
}
