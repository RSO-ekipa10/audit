// Secret settings from files, one per key, the way Kubernetes mounts a Secret (ADR-064). An environment variable is
// handed on to every child process and shows in a dump of the environment; a file does neither. The files are read once,
// at start: a changed Secret needs a restart.
//
// This file and its test are the same in every service of the platform, so they import nothing from the service.

import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

/** A name an environment variable of ours can have. */
const KEY = /^[A-Z_][A-Z0-9_]*$/;
/** Far above any key or connection string: a larger file is something else, mounted by mistake. */
const MAX_BYTES = 64 * 1024;

/** The message names the directory or the file, never a value. */
export class SecretFilesError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SecretFilesError";
  }
}

const codeOf = (error: unknown): string => (error as NodeJS.ErrnoException | null)?.code ?? "unknown error";

/**
 * One entry for each file of `dir` whose name can be a variable's; one line break at its end is not part of the value.
 * In a mounted Secret the keys are links into a hidden directory (`KEY -> ..data/KEY`, `..data -> ..2026_01_31_...`), so
 * links are followed and everything hidden is left out.
 */
export function readSecretFiles(dir: string): Record<string, string> {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch (error) {
    throw new SecretFilesError(`SECRETS_DIR: the directory ${dir} cannot be read (${codeOf(error)})`);
  }
  const values: Record<string, string> = {};
  for (const name of names) {
    if (!KEY.test(name)) continue;
    const path = join(dir, name);
    try {
      const entry = statSync(path);
      if (!entry.isFile()) continue;
      if (entry.size > MAX_BYTES) throw new SecretFilesError(`SECRETS_DIR: the file ${path} is larger than ${MAX_BYTES} bytes`);
      values[name] = readFileSync(path, "utf8").replace(/\r?\n$/, "");
    } catch (error) {
      if (error instanceof SecretFilesError) throw error;
      throw new SecretFilesError(`SECRETS_DIR: the file ${path} cannot be read (${codeOf(error)})`);
    }
  }
  return values;
}

/**
 * The environment with the files of SECRETS_DIR laid over it: a file wins over a variable of the same name. Without
 * SECRETS_DIR it is the environment as it is, as in a local run. `env` itself never changes, so no secret gets into
 * process.env.
 */
export function withSecretFiles(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const dir = env["SECRETS_DIR"]?.trim();
  return dir ? { ...env, ...readSecretFiles(dir) } : env;
}
