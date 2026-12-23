// GitLab through the signed-in glab. GET requests only.
import { isSourceDown, limit, retryNetwork, run } from "./run.mjs";
import { UNDECIDED, summarizeReview, summarizeThreads } from "./rules.mjs";

const PAGE = 100;
const MAX_PAGES = 10;
const PARALLEL = 6;
// GitLab throttles updated_at: notes, approvals and pushes land up to a couple of minutes after
// it without moving it again. Details read that close to updated_at are read once more.
const SETTLE_MS = 5 * 60_000;
// Covers what never moves updated_at at all.
const MAX_AGE_MS = 20 * 60_000;

// glab's own side requests (usage statistics, update check) are not needed here.
const QUIET = { GLAB_NO_PROMPT: "1", GLAB_SEND_TELEMETRY: "false", GLAB_CHECK_UPDATE: "false" };

export function glabApi(host) {
  return async (path) => JSON.parse(await retryNetwork(() => run("glab", ["api", "--hostname", host, "--method", "GET", path], { env: QUIET })));
}

export async function fetchAll(api, path) {
  const all = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const part = await api(`${path}${path.includes("?") ? "&" : "?"}per_page=${PAGE}&page=${page}`);
    all.push(...part);
    if (part.length < PAGE) break;
  }
  return all;
}

function toMr(raw) {
  return {
    id: raw.id,
    projectId: raw.project_id,
    iid: raw.iid,
    ref: raw.references?.full ?? `!${raw.iid}`,
    title: raw.title,
    url: raw.web_url,
    author: raw.author?.name ?? "",
    authorId: raw.author?.id,
    authorLogin: raw.author?.username ?? "",
    draft: Boolean(raw.draft),
    sha: raw.sha,
    has_conflicts: Boolean(raw.has_conflicts),
    detailed_merge_status: raw.detailed_merge_status,
    updatedAt: raw.updated_at,
    // Beyond updated_at: the head moves with a push, the count with a comment.
    key: [raw.updated_at, raw.sha, raw.user_notes_count].join("|"),
  };
}

/** Keeps the last good lists in memory and reads details only for the MRs that changed. */
export function createGitlab({ api, log = () => {}, now = Date.now, onProgress = () => {} }) {
  const slot = limit(PARALLEL);
  const get = (path) => slot(() => api(path));
  const details = new Map();
  const decided = new Map();
  let me = null;

  const isFresh = (entry, mr) => {
    if (!entry || entry.key !== mr.key) return false;
    if (entry.at - Date.parse(mr.updatedAt) < SETTLE_MS) return false;
    return now() - entry.at < entry.maxAge;
  };

  async function readDetails(kind, mr) {
    const at = now();
    const base = `projects/${mr.projectId}/merge_requests/${mr.iid}`;
    const discussionsRead = fetchAll(get, `${base}/discussions`);
    const summary =
      kind === "review"
        ? await Promise.all([get(`${base}/approvals`), discussionsRead]).then(([approvals, discussions]) =>
            summarizeReview({ authorId: mr.authorId, approvals, discussions, me }),
          )
        : summarizeThreads({ discussions: await discussionsRead, me });
    // Spread the age refreshes so that they don't all fall on one poll.
    return { key: mr.key, at, summary, maxAge: MAX_AGE_MS * (0.75 + (mr.id % 100) / 200) };
  }

  /** GitLab recomputes the merge status lazily; reading the MR itself asks for it. */
  async function settleStatus(mr) {
    const known = decided.get(mr.id);
    if (!UNDECIDED.has(mr.detailed_merge_status)) {
      decided.set(mr.id, { sha: mr.sha, status: mr.detailed_merge_status, askedAt: 0 });
      return;
    }
    if (!known || now() - known.askedAt > SETTLE_MS) {
      const status = (await get(`projects/${mr.projectId}/merge_requests/${mr.iid}`)).detailed_merge_status;
      const answered = !UNDECIDED.has(status);
      decided.set(mr.id, { sha: mr.sha, status: answered ? status : known?.sha === mr.sha ? known.status : undefined, askedAt: now() });
    }
    const latest = decided.get(mr.id);
    if (latest.sha === mr.sha && latest.status) mr.detailed_merge_status = latest.status;
  }

  async function refresh() {
    me ??= await get("user").then(({ id, username }) => ({ id, username }));
    const list = async (who) => (await fetchAll(get, `merge_requests?scope=all&state=opened&${who}=${encodeURIComponent(me.username)}`)).map(toMr);
    const [reviews, own] = await Promise.all([list("reviewer_username"), list("author_username")]);
    const wanted = [...reviews.map((mr) => ["review", mr]), ...own.map((mr) => ["own", mr])];
    const stale = wanted.filter(([kind, mr]) => !isFresh(details.get(`${kind}:${mr.id}`), mr));
    const snapshot = () => {
      const join = (kind, mrs) => mrs.map((mr) => ({ ...mr, summary: details.get(`${kind}:${mr.id}`)?.summary }));
      return { reviews: join("review", reviews), own: join("own", own) };
    };
    const first = stale.some(([kind, mr]) => !details.has(`${kind}:${mr.id}`));
    let done = 0;
    let down = null;
    let failed = 0;
    const attempt = async (what, job) => {
      if (down) return;
      try {
        await job();
      } catch (error) {
        failed++;
        log(`GitLab: не удалось прочитать ${what}: ${error.message}`);
        if (isSourceDown(error)) down ??= error;
      }
    };
    if (first) onProgress(snapshot(), { done, total: stale.length });
    await Promise.all([
      ...own.map((mr) => attempt(`статус MR ${mr.id}`, () => settleStatus(mr))),
      ...stale.map(([kind, mr]) =>
        attempt(`обсуждения MR ${mr.id}`, async () => {
          details.set(`${kind}:${mr.id}`, await readDetails(kind, mr));
          done++;
          if (first) onProgress(snapshot(), { done, total: stale.length });
        }),
      ),
    ]);
    const alive = new Set(wanted.map(([kind, mr]) => `${kind}:${mr.id}`));
    for (const key of details.keys()) if (!alive.has(key)) details.delete(key);
    const ownIds = new Set(own.map((mr) => mr.id));
    for (const id of decided.keys()) if (!ownIds.has(id)) decided.delete(id);
    log(`GitLab: ревью ${reviews.length}, свои ${own.length}, подробности перечитаны у ${done}${failed ? `, ошибок ${failed}` : ""}`);
    // The lists are current either way; say that some details are not.
    return { data: snapshot(), error: down };
  }

  return { refresh };
}
