/**
 * "What did this folder look like before?" — a read-only copy of a git revision in a temp dir.
 * Uses a private index file, so the user's index, working tree, branches and stash are never touched.
 */
import { execFile } from "node:child_process";
import { copyFile, mkdtemp, mkdir, readdir, realpath, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";

export interface Baseline {
  dir: string;
  /** Short commit id the copy was taken from. */
  commit: string;
  /** False when the folder is identical to that commit (nothing to verify). */
  changed: boolean;
  dispose(): Promise<void>;
}

function git(cwd: string, args: string[], env: Record<string, string> = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile("git", args, { cwd, env: { ...process.env, ...env }, maxBuffer: 256 * 1024 * 1024 }, (err, stdout, stderr) =>
      err ? reject(new Error((stderr || err.message).trim())) : resolve(stdout));
  });
}

export async function checkoutBaseline(root: string, ref = "HEAD"): Promise<Baseline> {
  const abs = path.resolve(root);
  let prefix: string;
  try { prefix = (await git(abs, ["rev-parse", "--show-prefix"])).trim(); }
  catch { throw new Error(`${abs} is not in a git repository, so there is no earlier version to compare with. Use list_api_calls (or \`flowtrace check\`) to see all current problems.`); }

  let commit: string;
  try { commit = (await git(abs, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`])).trim(); }
  catch { throw new Error(`"${ref}" is not a commit, branch or tag in ${abs}. In CI, check out the full history (fetch-depth: 0).`); }

  const tree = `${commit}:${prefix.replace(/\/$/, "")}`;
  try { await git(abs, ["rev-parse", "--verify", "--quiet", "--end-of-options", tree]); }
  catch { throw new Error(`${prefix || abs} does not exist at ${ref}.`); }

  const tmp = await mkdtemp(path.join(await realpath(os.tmpdir()), "flowtrace-base-"));
  const dispose = () => rm(tmp, { recursive: true, force: true });
  try {
    const dir = path.join(tmp, "tree");
    await mkdir(dir);
    const env = { GIT_INDEX_FILE: path.join(tmp, "index") };
    const top = (await git(abs, ["rev-parse", "--show-toplevel"])).trim();
    await git(top, ["read-tree", tree], env);
    await git(top, ["checkout-index", "--all", "--force", `--prefix=${dir}/`], env);
    await copyIgnoredEnv(abs, dir);
    const diff = await git(abs, ["diff", "--name-only", commit, "--", "."]);
    const untracked = await git(abs, ["ls-files", "--others", "--exclude-standard", "--", "."]);
    const changed = `${diff}\n${untracked}`.split("\n").some((f) => f && !/(^|\/)\.flowtrace\//.test(f));
    return { dir, commit: commit.slice(0, 7), changed, dispose };
  } catch (e) { await dispose(); throw e; }
}

/**
 * Base URLs often live in a git-ignored .env. Without it every URL in the old version would look
 * different, so carry over the ones git doesn't have.
 */
async function copyIgnoredEnv(from: string, to: string, depth = 0): Promise<void> {
  for (const e of await readdir(from, { withFileTypes: true })) {
    const [src, dst] = [path.join(from, e.name), path.join(to, e.name)];
    if (e.isFile() && /^\.env(\.|$)/.test(e.name) && !existsSync(dst)) await copyFile(src, dst);
    else if (e.isDirectory() && depth < 4 && !e.name.startsWith(".") && e.name !== "node_modules" && existsSync(dst)) await copyIgnoredEnv(src, dst, depth + 1);
  }
}
