import type { Logger } from "../../usecases/ports.js";
import { WatchedFile } from "./watched-file.js";
import type { WatchedFileOptions } from "./watched-file.js";

export interface LogLevelFileOptions extends Pick<WatchedFileOptions, "path" | "pollMs" | "debounceMs"> {
  /** The root logger: its level is the one of the start until the file names another. */
  logger: Logger & { level: string };
  levels: readonly string[];
}

/**
 * The runtime key LOG_LEVEL (ADR-037) from the mounted file, one JSON object such as {"LOG_LEVEL": "debug"}, followed while
 * the service runs. Without the file or the key the level is that of the start. A wrong file or value gets a warning and
 * changes nothing, so a typo cannot silence the logs. A request in progress keeps the level it began with.
 */
export function logLevelFile({ logger, levels, ...file }: LogLevelFileOptions): WatchedFile {
  const atStart = logger.level;
  const problem = (text: string): undefined => {
    logger.warn({ problem: text }, "The runtime configuration file has a problem");
    return undefined;
  };

  /** The level the text asks for; undefined when it is wrong. */
  function wanted(text: string): string | undefined {
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      return problem("the file is no valid JSON");
    }
    if (typeof json !== "object" || json === null || Array.isArray(json)) return problem("the file must hold one JSON object");
    const { LOG_LEVEL: level = atStart, ...others } = json as Record<string, unknown>;
    for (const name of Object.keys(others)) problem(`${name} is no runtime key`);
    return typeof level === "string" && levels.includes(level) ? level : problem(`LOG_LEVEL must be one of: ${levels.join(", ")}`);
  }

  return new WatchedFile({
    ...file,
    name: "runtime configuration",
    logger,
    onText: (text) => {
      const level = text === null ? atStart : wanted(text);
      if (level === undefined || level === logger.level) return false;
      logger.info({ logLevel: level }, "The log level changes");
      logger.level = level;
      return true;
    },
  });
}
