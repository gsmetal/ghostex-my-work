// Which Ghostex project is a checkout of which repository, read from the git remotes.
import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { limit, run } from "./run.mjs";

export const readOrigin = (folder) => run("git", ["-C", folder, "config", "--get", "remote.origin.url"], { timeout: 10_000 }).catch(() => "");

/** "main" for a checkout of its own, "worktree" (its .git is a file), or "inside" for a subfolder. */
export async function readKind(folder) {
  const git = await lstat(join(folder, ".git")).catch(() => null);
  return !git ? "inside" : git.isDirectory() ? "main" : "worktree";
}

const REMOTE = /^(?:(?:https?|ssh|git):\/\/(?:[^@/]+@)?([\w.-]+)(?::\d+)?\/|(?:[\w.-]+@)?([\w.-]+):(?!\/))\/*([\w.~+-]+(?:\/[\w.~+-]+)+)\/*$/i;

/** "host/group/name" of a git remote, else null. The URL may hold credentials: never log it. */
export function remoteRepo(url) {
  const match = REMOTE.exec(url.trim());
  if (!match) return null;
  const host = (match[1] ?? match[2]).toLowerCase();
  return `${host === "ssh.github.com" ? "github.com" : host}/${match[3].replace(/\.git$/i, "")}`;
}

/** "host/group/name" of a merge request or pull request address, else null. */
export function pageRepo(url) {
  const match = /^https:\/\/([^/:]+)(?::\d+)?\/(.+?)\/(?:-\/merge_requests|pull)\/\d+/.exec(url);
  return match ? `${match[1].toLowerCase()}/${match[2]}` : null;
}

const RANK = { main: 0, inside: 1, worktree: 2 };

/** The project to start work in: the main checkout before its worktrees. */
export function projectFor(url, repos) {
  const wanted = pageRepo(url)?.toLowerCase();
  if (!wanted) return null;
  const found = repos.filter(({ repo }) => repo.toLowerCase() === wanted).sort((a, b) => RANK[a.kind] - RANK[b.kind]);
  return found[0]?.projectId ?? null;
}

export function createRepos({ originOf = readOrigin, kindOf = readKind } = {}) {
  const slot = limit(4);
  /** [{ projectId, repo, kind }] for the projects that have a readable remote. */
  return async function readRepos(projects) {
    const found = await Promise.all(
      projects.map(({ projectId, path }) =>
        slot(async () => {
          const repo = path ? remoteRepo(await originOf(path)) : null;
          return repo && { projectId, repo, kind: await kindOf(path) };
        }),
      ),
    );
    return found.filter(Boolean);
  };
}
