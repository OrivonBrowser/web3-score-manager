import { closeSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "./config.ts";
import { Watch } from "./engine.ts";
import type { RunParts } from "./engine.ts";
import { readRequests } from "./list.ts";
import { clip, log } from "./log.ts";
import { runErrorDue } from "./state.ts";
import { formatRunError, telegramSender } from "./telegram.ts";

export type { RunParts } from "./engine.ts";

function lock(stateDir: string): (() => void) | null {
  mkdirSync(stateDir, { recursive: true });
  const file = path.join(stateDir, "run.lock");
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(file, "wx");
      writeFileSync(fd, String(process.pid));
      closeSync(fd);
      return () => rmSync(file, { force: true });
    } catch {
      let pid = 0;
      try {
        pid = Number(readFileSync(file, "utf8"));
      } catch {
        // the other run just finished
      }
      let alive = false;
      try {
        process.kill(pid, 0);
        alive = pid > 0;
      } catch {
        alive = false;
      }
      if (alive) return null;
      rmSync(file, { force: true });
    }
  }
  return null;
}

export async function main(env: Record<string, string | undefined> = process.env, parts: RunParts = {}): Promise<number> {
  const config = loadConfig(env);
  const telegram =
    parts.telegram ??
    (config.telegramBotToken !== undefined && config.telegramChatId !== undefined ? telegramSender(config.telegramBotToken, config.telegramChatId, log) : null);
  const unlock = lock(config.stateDir);
  if (!unlock) {
    log("another run is in progress");
    return 0;
  }
  try {
    const watch = new Watch(config, parts, telegram);
    log(`run starts${config.dryRun ? " (dry run)" : ""}`);
    try {
      await watch.run();
      watch.end();
      log("run finished");
      return 0;
    } catch (e) {
      const message = watch.redact(clip(e instanceof Error ? e.message : String(e), 300));
      log(`run crashed: ${message}`);
      const now = new Date();
      if (runErrorDue(watch.state, now) && (await watch.say(formatRunError(message)))) watch.state.lastRunError = { at: now.toISOString(), message };
      watch.end(message);
      return 1;
    }
  } finally {
    // What is left in the folder starts the watch again as soon as this run ends: a fault that lasts must not be a busy loop.
    const { waiting, bad } = readRequests(config.requestsDir);
    if (!config.dryRun && waiting.length + bad.length > 0) await new Promise((resolve) => setTimeout(resolve, config.crashPauseS * 1000));
    unlock();
  }
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  process.exitCode = await main();
}
