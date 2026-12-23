// A small stand-in for the Ghostex extension API, with made-up sessions. Used by the tests, and by
// hand: `node tests/mock-ghostex.mjs 4810 [project folder…]` prints how to start the server on it.
import { createServer } from "node:http";
import { pathToFileURL } from "node:url";
import { checkPanel } from "./check-panel.mjs";

export const SESSIONS = [
  { session: "Pdemo:Gask", projectId: "Pdemo", sessionId: "Gask", title: "Выбор формата отчёта", role: "session", activity: "working", lifecycleState: "running", awaitingAnswer: true, awaitingApproval: false, pendingQuestionCount: 0, lastActiveAt: "2026-01-10T09:00:00Z", work: null },
  { session: "Pdemo:Gwork", projectId: "Pdemo", sessionId: "Gwork", title: "Починка импорта", role: "thread", coordinator: "Pdemo:Gboss", activity: "working", lifecycleState: "running", awaitingAnswer: false, awaitingApproval: false, pendingQuestionCount: 0, lastActiveAt: "2026-01-10T10:00:00Z", work: null },
  { session: "Pdemo:Gboss", projectId: "Pdemo", sessionId: "Gboss", title: "Координатор импорта", role: "coordinator", activity: "attention", lifecycleState: "running", awaitingAnswer: false, awaitingApproval: false, pendingQuestionCount: 0, lastActiveAt: "2026-01-10T08:00:00Z", work: null },
  { session: "Pdemo:Gidle", projectId: "Pdemo", sessionId: "Gidle", title: "Разбор логов", role: "session", activity: "idle", lifecycleState: "running", awaitingAnswer: false, awaitingApproval: false, pendingQuestionCount: 0, lastActiveAt: "2026-01-09T08:00:00Z", work: null },
  { session: "Pdemo:Gold", projectId: "Pdemo", sessionId: "Gold", title: "Спящая сессия", role: "session", activity: "idle", lifecycleState: "sleeping", awaitingAnswer: false, awaitingApproval: false, pendingQuestionCount: 0, lastActiveAt: "2026-01-01T08:00:00Z", work: null },
];

export async function startMock({
  port = 0,
  token = "mock-token",
  sessions = SESSIONS,
  projects = [{ projectId: "Pdemo", title: "Демо", path: "/nonexistent/demo" }],
  granted = ["projects.read", "sessions.read", "sessions.open", "agents.start", "exec", "network", "cli"],
  preferences = {},
} = {}) {
  const mock = { sessions, projects, granted, preferences, panels: [], sidePanels: [], refused: [], requests: [], streams: new Set() };
  mock.emit = (event) => mock.streams.forEach((stream) => stream.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`));

  /** An extension action is a name, or a name with data that comes back with the event. */
  mock.act = ({ extension }, at = {}) => mock.emit({ type: "panelAction", ...at, ...(typeof extension === "string" ? { name: extension } : extension) });

  /** Presses a menu item as the app does: Ghostex passes on only an action the shown row offers. */
  mock.tap = (itemId, title, surface = "sidebar") => {
    const shown = { sidebar: mock.panels, sidePanel: mock.sidePanels }[surface].at(-1);
    for (const block of shown.blocks) {
      const item = block.items?.find(({ id }) => id === itemId)?.menu?.find((entry) => entry.title === title);
      if (item) return mock.act(item.action, { surface, blockId: block.id, itemId });
    }
    throw new Error(`${itemId} has no menu item "${title}"`);
  };

  const server = createServer(async (request, response) => {
    const answer = (status, body) => response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    const refuse = (status, message) => answer(status, { ok: false, error: "refused", message });
    let text = "";
    for await (const chunk of request) text += chunk;
    const route = `${request.method} ${request.url}`;
    mock.requests.push(route);
    if (request.headers.authorization !== `Bearer ${token}`) return refuse(401, "Send the token.");
    const needs = (permission) => mock.granted.includes(permission) || void refuse(403, `The user hasn't granted ${permission}.`);
    if (route === "GET /api/ext/v1/sessions") return needs("sessions.read") && answer(200, { ok: true, sessions: mock.sessions });
    if (route === "GET /api/ext/v1/projects") return needs("projects.read") && answer(200, { ok: true, projects: mock.projects });
    if (route === "POST /api/listExtensions") {
      return answer(200, { ok: true, result: { extensions: [{ id: "ghostex-my-work", state: { preferences: mock.preferences, grantedPermissions: mock.granted } }] } });
    }
    if (route === "GET /api/ext/v1/events") {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write('event: ready\ndata: {"type":"ready"}\n\n');
      mock.streams.add(response);
      return response.on("close", () => mock.streams.delete(response));
    }
    // Both surfaces the manifest declares; the sidebar is the one Ghostex assumes.
    const { pathname, searchParams } = new URL(request.url, "http://mock");
    if ((request.method === "PUT" || request.method === "PATCH") && pathname === "/api/ext/v1/panel") {
      const surface = searchParams.get("surface") ?? "sidebar";
      const shown = { sidebar: mock.panels, sidePanel: mock.sidePanels }[surface];
      if (!shown) return refuse(400, `Unknown panel surface "${surface}"; use sidebar or sidePanel.`);
      const payload = JSON.parse(text);
      let document;
      if (request.method === "PUT") {
        if (payload.baseRevision !== undefined && payload.baseRevision !== shown.length) return refuse(409, "Panel revision mismatch.");
        document = payload.document;
      } else {
        const allowed = ["blocks", "removeBlocks", "title", "tabs", "badge", "baseRevision"];
        const unknown = Object.keys(payload).find((key) => !allowed.includes(key));
        if (unknown) return refuse(400, `Unknown panel patch key ${unknown}; use blocks, removeBlocks, title, tabs, badge or baseRevision.`);
        if (payload.baseRevision !== undefined && payload.baseRevision !== shown.length) return refuse(409, "Panel revision mismatch.");
        const current = shown.at(-1) ?? { schema: 1, blocks: [] };
        const nextBlocks = [...(current.blocks ?? [])].filter((block) => !(payload.removeBlocks ?? []).includes(block.id));
        for (const block of payload.blocks ?? []) {
          const index = nextBlocks.findIndex((item) => item.id === block.id);
          if (index >= 0) nextBlocks[index] = block;
          else nextBlocks.push(block);
        }
        document = {
          ...current,
          ...(Object.hasOwn(payload, "title") && { title: payload.title }),
          ...(Object.hasOwn(payload, "tabs") && { tabs: payload.tabs }),
          ...(Object.hasOwn(payload, "badge") && { badge: payload.badge }),
          blocks: nextBlocks,
        };
      }
      const problems = checkPanel(document, new Set(mock.granted), { surface });
      if (problems.length > 0) {
        mock.refused.push(problems);
        return refuse(400, problems.join("; "));
      }
      shown.push(document);
      return answer(200, { ok: true, revision: shown.length });
    }
    return refuse(404, `${route} is not an extension API route.`);
  });
  await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
  mock.url = `http://127.0.0.1:${server.address().port}`;
  mock.close = () => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  };
  return mock;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const [port = "4810", ...folders] = process.argv.slice(2);
  const projects = folders.map((path, i) => ({ projectId: `Pdemo${i || ""}`, title: path.split("/").at(-1), path }));
  const mock = await startMock({ port: Number(port), ...(projects.length > 0 && { projects }) });
  console.log(`GHOSTEX_API_URL=${mock.url} GHOSTEX_API_TOKEN=mock-token node src/server.mjs 4811`);
  let shown = 0;
  setInterval(() => {
    if (mock.panels.length === shown) return;
    shown = mock.panels.length;
    // Titles only: this is a check of the shape, not a copy of the data.
    const last = mock.panels.at(-1);
    const badge = last.badge !== undefined ? `, badge ${JSON.stringify(last.badge)}` : "";
    console.log(`\nПанель ${shown}, ${Buffer.byteLength(JSON.stringify(last))} байт${badge}`);
    for (const block of last.blocks) console.log(`  ${block.id}: ${block.title ?? block.label ?? block.type}`);
  }, 1000);
}
