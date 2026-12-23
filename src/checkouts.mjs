// A local copy of an MR's repository: one that is already there, else a new clone. Nothing here
// changes a folder that existed before.
import { lstat, mkdtemp, readdir, rename, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { pageRepo, readKind, readOrigin, remoteRepo } from "./repos.mjs";
import { failure, limit, run, shortReason } from "./run.mjs";

const CLONE_MS = 10 * 60_000;

const shortPath = (path) => (path.startsWith(`${homedir()}/`) ? `~${path.slice(homedir().length)}` : path);

function cloneReason(error) {
  const text = error.message;
  if (/could not read (?:Username|Password)|Authentication failed|HTTP Basic|error: 40[13]\b/i.test(text)) return "git не пустили в репозиторий, проверьте вход";
  if (/not found|could not be found/i.test(text)) return "репозиторий не найден или нет доступа";
  if (/Could not resolve host/i.test(text)) return "нет сети";
  if (/No space left/i.test(text)) return "на диске нет места";
  return shortReason(error);
}

/** `protocols` is what git may use to clone: the tests have their repository in a folder. */
export function createCheckouts({ protocols = "https", timeout = CLONE_MS } = {}) {
  // Without a terminal or a window to ask in, a missing login is an error at once.
  const env = { GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "", GCM_INTERACTIVE: "never", GIT_ALLOW_PROTOCOL: protocols, LC_ALL: "C" };

  /** The folder of this repository among the direct subfolders, by its remote; null when there is none. */
  async function find(url, folders) {
    const wanted = pageRepo(url)?.toLowerCase();
    const slot = limit(8);
    const look = async (path) => {
      const kind = await readKind(path);
      // A plain folder would answer with the remote of a repository above it.
      if (kind === "inside" || remoteRepo(await readOrigin(path))?.toLowerCase() !== wanted) return null;
      return { path, kind };
    };
    const found = [];
    for (const folder of folders) {
      const names = (await readdir(folder).catch(() => [])).filter((name) => !name.startsWith(".")).sort();
      found.push(...(await Promise.all(names.map((name) => slot(() => look(join(folder, name)))))));
    }
    const copies = found.filter(Boolean);
    // Of several own checkouts the one named like the repository, then the first.
    const rank = ({ path, kind }) => (kind === "main" ? 0 : 2) + (basename(path).toLowerCase() === basename(wanted) ? 0 : 1);
    return copies.sort((a, b) => rank(a) - rank(b))[0]?.path ?? null;
  }

  async function clone(url, folder) {
    const repo = pageRepo(url);
    const name = basename(repo);
    const target = join(folder, name);
    const taken = () => failure(`Папка занята: ${shortPath(target)}`, "В ней не этот репозиторий. Освободите её или укажите другую папку в настройках");
    if (!(await lstat(folder).catch(() => null))) throw failure(`Нет папки ${shortPath(folder)}`, "Клонировать некуда: укажите другую папку в настройках расширения");
    if (await lstat(target).catch(() => null)) throw taken();
    const address = `${new URL(url).origin}/${repo.slice(repo.indexOf("/") + 1)}.git`;
    let work = null;
    try {
      // Cloned aside: a half-made copy must never stand under the repository's name.
      work = await mkdtemp(join(folder, `.${name}-clone-`));
      await run("git", ["clone", "--quiet", "--", address, join(work, name)], { env, timeout });
      if (await lstat(target).catch(() => null)) throw taken();
      await rename(join(work, name), target);
      return target;
    } catch (error) {
      if (error.title) throw error;
      throw Object.assign(failure(`Не удалось клонировать ${name}`, cloneReason(error)), { cause: error });
    } finally {
      if (work) await rm(work, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
    }
  }

  return { provide: async (url, folders) => (await find(url, folders)) ?? (await clone(url, folders[0])), find };
}
