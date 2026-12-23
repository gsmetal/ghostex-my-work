// Open pull requests of the GitHub repositories behind the Ghostex projects, through gh. GET only.
import { isSourceDown, limit, retryNetwork, run } from "./run.mjs";

const MAX_REPOS = 30;
const PAGE = 100;

// gh's own side requests (usage statistics, update check) are not needed here.
const QUIET = { GH_HOST: "github.com", GH_PROMPT_DISABLED: "1", GH_TELEMETRY: "false", GH_NO_UPDATE_NOTIFIER: "1" };

export const ghApi = async (path) =>
  JSON.parse(await retryNetwork(() => run("gh", ["api", "--method", "GET", path], { env: QUIET })));

export function createGithub({ api = ghApi, log = () => {} } = {}) {
  const slot = limit(4);
  const lastGood = new Map();
  let login = null;

  /** `checkouts` is what repos.mjs read: the repositories behind the Ghostex projects. */
  async function refresh(checkouts) {
    const repos = new Map();
    for (const { repo } of checkouts) {
      const name = /^github\.com\/([\w-]+\/[\w.-]+)$/i.exec(repo)?.[1];
      if (name && !repos.has(name.toLowerCase())) repos.set(name.toLowerCase(), name);
    }
    if (repos.size > MAX_REPOS) log(`GitHub: репозиториев ${repos.size}, читаю первые ${MAX_REPOS}`);
    const names = [...repos.values()].slice(0, MAX_REPOS);
    if (names.length === 0) return { data: { repos: 0, pulls: [] }, error: null };
    login ??= (await api("user")).login;
    let problem = null;
    await Promise.all(
      names.map((repo) =>
        slot(async () => {
          try {
            const pulls = await api(`repos/${repo}/pulls?state=open&sort=updated&direction=desc&per_page=${PAGE}`);
            lastGood.set(repo, pulls.map((pull) => ({
              id: pull.id,
              ref: `${repo.split("/")[1]}#${pull.number}`,
              title: pull.title,
              url: pull.html_url,
              author: pull.user?.login ?? "",
              mine: pull.user?.login === login,
              wantsMe: (pull.requested_reviewers ?? []).some((user) => user.login === login),
              draft: Boolean(pull.draft),
              updatedAt: pull.updated_at,
            })));
          } catch (error) {
            log(`GitHub: не удалось прочитать ${repo}: ${error.message}`);
            if (!problem || isSourceDown(error)) problem = error;
          }
        }),
      ),
    );
    for (const repo of lastGood.keys()) if (!names.includes(repo)) lastGood.delete(repo);
    const pulls = names.flatMap((repo) => lastGood.get(repo) ?? []);
    log(`GitHub: репозиториев ${names.length}, открытых PR ${pulls.length}`);
    return { data: { repos: names.length, pulls }, error: problem };
  }

  return { refresh };
}
