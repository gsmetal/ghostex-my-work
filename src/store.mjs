// A small file in the extension's data folder: normalized MR address -> entry. No titles go there.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** `title` names the file's contents in the log, `none` says what follows when it can't be read. */
export function openStore({ dir, name, title, none, isEntry, log }) {
  const file = dir ? join(dir, `${name}.json`) : null;

  function read() {
    if (!file) return new Map();
    try {
      const found = Object.entries(JSON.parse(readFileSync(file, "utf8"))[name]);
      const good = found.filter(([, entry]) => isEntry(entry));
      if (good.length < found.length) log(`${title}: не разобрано записей ${found.length - good.length}`);
      return new Map(good);
    } catch (error) {
      log(`${title}: ${error.code === "ENOENT" ? "файла ещё нет" : `файл не прочитан (${error.code ?? error.name})`}, ${none}`);
      return new Map();
    }
  }

  const entries = read();

  function save() {
    if (!file) return;
    try {
      mkdirSync(dir, { recursive: true });
      writeFileSync(`${file}.tmp`, `${JSON.stringify({ version: 1, [name]: Object.fromEntries(entries) }, null, 1)}\n`);
      renameSync(`${file}.tmp`, file);
    } catch (error) {
      log(`${title}: не записаны, после перезапуска пропадут: ${error.message}`);
    }
  }

  return { entries, save };
}
