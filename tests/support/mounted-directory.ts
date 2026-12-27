import { access, mkdir, mkdtemp, readlink, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * A directory that changes the way the kubelet updates a mounted ConfigMap: each file is a link into "..data", which is
 * a link to a directory with one version of all files; an update makes the next directory, swaps "..data" and removes
 * the old one.
 */
export async function mountedDirectory() {
  const dir = await mkdtemp(join(tmpdir(), "audit-mounted-"));
  let version = 0;

  async function swap(files: Record<string, string>): Promise<void> {
    const next = `..version_${++version}`;
    const before = await readlink(join(dir, "..data")).catch(() => null);
    await mkdir(join(dir, next));
    for (const [name, text] of Object.entries(files)) await writeFile(join(dir, next, name), text);
    await symlink(next, join(dir, "..data_tmp"));
    await rename(join(dir, "..data_tmp"), join(dir, "..data"));
    for (const name of Object.keys(files)) await access(join(dir, name)).catch(() => symlink(join("..data", name), join(dir, name)));
    if (before !== null) await rm(join(dir, before), { recursive: true });
  }

  return { dir, swap };
}
