// Staging workspaces: a fresh git worktree of the current version, outside app/.
// The agent edits only here. The live app and its history are never touched.
// Git runs only through execFile, never a shell.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import path from 'node:path';
import { WORKSPACE_ID_RE as ID_RE } from '../constants/patterns.js';

const execFileP = promisify(execFile);

/** @param {string} cwd @param {string[]} args */
async function git(cwd, args) {
  const { stdout } = await execFileP('git', args, { cwd, windowsHide: true, maxBuffer: 50 * 1024 * 1024 });
  return stdout;
}

/** @param {string} dir */
function removeDir(dir) {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
}

/**
 * @param {{ appDir: string, workspacesDir: string, id: string, ref?: string }} o
 *   ref: HEAD (the live version, the default) or the full hash of a saved commit, such as an
 *   undo that is about to be verified. Nothing else is accepted.
 */
export async function createWorkspace({ appDir, workspacesDir, id, ref = 'HEAD' }) {
  if (typeof id !== 'string' || !ID_RE.test(id)) throw new Error('Invalid workspace id.');
  if (typeof ref !== 'string' || !/^(HEAD|[0-9a-f]{40})$/.test(ref)) throw new Error('Invalid workspace version.');
  fs.mkdirSync(workspacesDir, { recursive: true });
  const dir = path.join(workspacesDir, id);
  // From a saved version (HEAD by default), so uncommitted edits and data/ never come along.
  const base = (await git(appDir, ['rev-parse', `${ref}^{commit}`])).trim();
  await git(appDir, ['worktree', 'add', '--detach', '--quiet', dir, base]);

  return {
    id,
    dir,
    /** The version this workspace was staged from. */
    base,

    /** @returns {Promise<{ path: string, status: 'added'|'modified'|'deleted' }[]>} */
    async changedFiles() {
      const out = await git(dir, ['-c', 'status.renames=false', 'status', '--porcelain=v1', '-z', '--untracked-files=all']);
      return out
        .split('\0')
        .filter((entry) => entry.length > 3)
        .map((entry) => {
          const xy = entry.slice(0, 2);
          const file = entry.slice(3);
          /** @type {'added'|'modified'|'deleted'} */
          let status = 'modified';
          if (xy === '??' || xy.includes('A')) status = 'added';
          else if (xy.includes('D')) status = 'deleted';
          return { path: file, status };
        });
    },

    /** Unified diff of everything the agent did, including new and deleted files. */
    async diff() {
      await git(dir, ['add', '-A']); // stages inside this worktree's own index only
      return git(dir, ['diff', '--cached', '--no-color', '--no-ext-diff', '--no-renames', 'HEAD']);
    },

    /**
     * Saves the staged changes as a new commit on top of `base` and returns its hash.
     * The message goes through a file (-F) and is kept verbatim. data/ is git-ignored, so it is never included.
     * Nothing outside this worktree moves: the live app only changes when promote() fast-forwards it.
     */
    async commit(message) {
      await git(dir, ['add', '-A']);
      if (!(await git(dir, ['diff', '--cached', '--name-only'])).trim()) throw new Error('Nothing to commit.');
      const messageFile = path.join(workspacesDir, `${id}.commitmsg`);
      fs.writeFileSync(messageFile, message, 'utf8');
      try {
        await git(dir, ['commit', '--quiet', '--no-verify', '--cleanup=verbatim', '-F', messageFile]);
      } finally {
        fs.rmSync(messageFile, { force: true });
      }
      return (await git(dir, ['rev-parse', 'HEAD'])).trim();
    },

    /** Removes the workspace and its git record. Safe to call twice. */
    async discard() {
      try {
        await git(appDir, ['worktree', 'remove', '--force', dir]);
      } catch {
        /* already gone, or git could not; the folder is removed below either way */
      }
      removeDir(dir);
      try {
        await git(appDir, ['worktree', 'prune']);
      } catch {
        /* nothing to prune */
      }
      if (fs.existsSync(dir)) throw new Error('The staging folder could not be removed.');
    },
  };
}

/** At start-up nothing can be running, so every workspace on disk is a leftover from a crash. */
export async function sweepWorkspaces({ appDir, workspacesDir }) {
  if (fs.existsSync(workspacesDir)) {
    for (const name of fs.readdirSync(workspacesDir)) removeDir(path.join(workspacesDir, name));
  }
  try {
    await git(appDir, ['worktree', 'prune']);
  } catch {
    /* the app repo does not exist yet */
  }
}
