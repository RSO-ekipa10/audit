import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SecretFilesError, readSecretFiles, withSecretFiles } from "../src/secret-files.js";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "secret-files-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const write = (name: string, content: string): void => writeFileSync(join(dir, name), content);

/** The error of a call that has to fail. */
function errorOf(call: () => unknown): Error {
  try {
    call();
  } catch (error) {
    return error as Error;
  }
  throw new Error("the call did not fail");
}

describe("readSecretFiles", () => {
  it("gives one entry per file, under the file's name", () => {
    write("DATABASE_URL", "postgres://db/one");
    write("_KEY_2", "two");
    write("EMPTY", "");

    expect(readSecretFiles(dir)).toEqual({ DATABASE_URL: "postgres://db/one", _KEY_2: "two", EMPTY: "" });
  });

  it.each([
    ["a line feed", "value\n", "value"],
    ["a Windows line end", "value\r\n", "value"],
    ["only the last of two", "value\n\n", "value\n"],
    ["nothing inside the value", " first line\nsecond line \n", " first line\nsecond line "],
    ["nothing from a value without one", "value ", "value "],
  ])("takes %s off the end", (_what, content, value) => {
    write("KEY", content);

    expect(readSecretFiles(dir)).toEqual({ KEY: value });
  });

  it("reads a mounted Secret, whose keys are links into a hidden directory, and nothing twice", () => {
    const version = "..2026_01_31_10_00_00.123456789";
    mkdirSync(join(dir, version));
    write(join(version, "DATABASE_URL"), "postgres://db/one");
    write(join(version, "CLIENT_SECRET"), "s3cret\n");
    symlinkSync(version, join(dir, "..data"));
    for (const key of ["DATABASE_URL", "CLIENT_SECRET"]) symlinkSync(join("..data", key), join(dir, key));

    expect(readSecretFiles(dir)).toEqual({ DATABASE_URL: "postgres://db/one", CLIENT_SECRET: "s3cret" });
  });

  it("skips what no variable is called and what is no file", () => {
    write("KEY", "value");
    for (const name of [".HIDDEN", "lower_case", "tls.crt", "WITH-DASH", "2FA"]) write(name, "left out");
    mkdirSync(join(dir, "DIRECTORY"));

    expect(readSecretFiles(dir)).toEqual({ KEY: "value" });
  });

  it("finds nothing in an empty directory, which is what an optional Secret that does not exist mounts", () => {
    expect(readSecretFiles(dir)).toEqual({});
  });

  it("names a directory it cannot read, and the setting that led there", () => {
    const missing = join(dir, "missing");
    const error = errorOf(() => readSecretFiles(missing));

    expect(error).toBeInstanceOf(SecretFilesError);
    expect(error.message).toBe(`SECRETS_DIR: the directory ${missing} cannot be read (ENOENT)`);
  });

  it("names a file it cannot read, and none of the values it read before", () => {
    write("A_KEY", "first-value");
    symlinkSync("..data/KEY", join(dir, "KEY"));
    const error = errorOf(() => readSecretFiles(dir));

    expect(error).toBeInstanceOf(SecretFilesError);
    expect(error.message).toBe(`SECRETS_DIR: the file ${join(dir, "KEY")} cannot be read (ENOENT)`);
  });

  it("takes a file of 64 KiB and refuses a larger one by its name alone", () => {
    write("KEY", "x".repeat(64 * 1024));
    expect(readSecretFiles(dir)["KEY"]).toHaveLength(64 * 1024);

    write("KEY", "x".repeat(64 * 1024 + 1));
    const error = errorOf(() => readSecretFiles(dir));

    expect(error).toBeInstanceOf(SecretFilesError);
    expect(error.message).toBe(`SECRETS_DIR: the file ${join(dir, "KEY")} is larger than 65536 bytes`);
  });
});

describe("withSecretFiles", () => {
  it.each([{ KEY: "variable" }, { KEY: "variable", SECRETS_DIR: "" }, { KEY: "variable", SECRETS_DIR: "  " }])("gives the environment back as it is for %o", (env) => {
    expect(withSecretFiles(env)).toBe(env);
  });

  it("lays the files over the environment: a file wins, the other variables stay", () => {
    write("KEY", "file");
    write("ONLY_A_FILE", "file");
    const env = { KEY: "variable", ONLY_A_VARIABLE: "variable", SECRETS_DIR: ` ${dir} ` };

    expect(withSecretFiles(env)).toEqual({ ...env, KEY: "file", ONLY_A_FILE: "file" });
  });

  it("leaves the environment it was given alone, so that no secret gets into process.env", () => {
    write("KEY", "file");
    const env = { SECRETS_DIR: dir };

    withSecretFiles(env);

    expect(env).toEqual({ SECRETS_DIR: dir });
  });

  it("fails when the directory it was told to use is not there", () => {
    expect(() => withSecretFiles({ SECRETS_DIR: join(dir, "missing") })).toThrow(SecretFilesError);
  });
});
