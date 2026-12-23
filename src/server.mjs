// The extension's server. Ghostex starts it as `node src/server.mjs {port}` while the extension is
// on and gives it GHOSTEX_API_URL, GHOSTEX_API_TOKEN and GHOSTEX_EXTENSION_DATA_DIR.
import { createServer } from "node:http";
import { createApp } from "./app.mjs";
import { createGhostex } from "./ghostex.mjs";
import { createGithub } from "./github.mjs";
import { createGitlab, glabApi } from "./gitlab.mjs";
import { createLog } from "./run.mjs";

const port = Number.parseInt(process.argv[2] ?? "", 10);
if (!(port > 0) || !process.env.GHOSTEX_API_URL || !process.env.GHOSTEX_API_TOKEN) {
  console.error("Сервер запускает Ghostex: нужны номер порта, GHOSTEX_API_URL и GHOSTEX_API_TOKEN.");
  process.exit(1);
}

const log = createLog();
// Ghostex doesn't restart an extension's server that died, so one bad answer must not end it.
process.on("uncaughtException", (error) => log(`Непойманная ошибка: ${error.stack}`));
process.on("unhandledRejection", (error) => log(`Непойманная ошибка: ${error?.stack ?? error}`));

const ghostex = createGhostex();
const app = createApp({
  ghostex,
  makeGitlab: (host, onProgress) => createGitlab({ api: glabApi(host), log, onProgress }),
  github: createGithub({ log }),
  log,
});

async function followEvents() {
  for (;;) {
    try {
      await ghostex.follow((event) => app.onEvent(event));
    } catch (error) {
      log.change("События", error.message);
    }
    await new Promise((resolve) => setTimeout(resolve, 3000));
  }
}

createServer((request, response) => {
  // Taps also come as POST /ghostex/panel-action; the event stream already brings them.
  const known = request.url === "/health" || request.url === "/ghostex/panel-action";
  request.resume();
  response.writeHead(known ? 200 : 404).end();
}).listen(port, "127.0.0.1", async () => {
  log(`Запущен: порт ${port}, node ${process.version}`);
  followEvents();
  await app.refreshAll();
  setInterval(() => app.tick(), 5000);
});
