import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Actor } from "./types.ts";

/** A commit Acta just made: who, what, and which vault paths it holds. */
export interface CommitInfo {
  hash: string;
  actor: Actor;
  messages: string[];
  at: string;
}

/** One file changed by a commit. Renames keep both paths. */
export interface CommitFile {
  status: "added" | "modified" | "deleted" | "renamed";
  path: string;
  oldPath?: string;
}

const AUTHORS: Record<Actor, string> = {
  user: "You (via Acta)",
  claude: "Claude (via Acta)",
  external: "External edit (via Acta)",
  google: "Google Calendar (via Acta)",
};

const VAULT_GITIGNORE = `.trash/
.DS_Store
.obsidian/workspace*.json
`;

/**
 * Versions the vault folder with git. Edits from the UI and from other apps are
 * batched (debounced); changes made by Claude are committed one action at a time.
 */
export class VaultGit {
  private pending: { actor: Actor; messages: string[]; paths: Set<string> } | null = null;
  private timer: NodeJS.Timeout | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  enabled = true;
  /** Called after each commit Acta makes (e.g. to queue Claude's changes for review). */
  onCommit?: (info: CommitInfo) => void | Promise<void>;

  constructor(
    private root: string,
    private debounceMs = 30_000,
  ) {}

  private git(args: string[], env: Record<string, string> = {}): Promise<string> {
    return new Promise((resolve, reject) => {
      execFile("git", args, { cwd: this.root, env: { ...process.env, ...env }, maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => {
        if (err) reject(Object.assign(new Error(stderr || err.message), { code: err.code, stdout }));
        else resolve(stdout);
      });
    });
  }

  async init(): Promise<void> {
    try {
      if (!existsSync(join(this.root, ".git"))) {
        await this.git(["init", "-q", "-b", "main"]);
      }
      if (!existsSync(join(this.root, ".gitignore"))) {
        await writeFile(join(this.root, ".gitignore"), VAULT_GITIGNORE);
        this.record("user", "Start versioning this vault", [".gitignore"]);
      }
    } catch (e) {
      this.enabled = false;
      console.warn(`[acta] git versioning disabled: ${(e as Error).message}`);
    }
  }

  /** Files changed since the last commit (e.g. left over when the app was killed). */
  async uncommittedPaths(): Promise<string[]> {
    if (!this.enabled) return [];
    try {
      const out = await this.git(["ls-files", "-z", "--modified", "--others", "--deleted", "--exclude-standard"]);
      return [...new Set(out.split("\0").filter(Boolean))];
    } catch {
      return [];
    }
  }

  /**
   * Record a change to some vault-relative paths. Claude's changes commit
   * immediately; others are batched. Each commit stages only its own paths,
   * so authorship stays accurate.
   */
  record(actor: Actor, message: string, paths: string[]): void {
    if (!this.enabled || paths.length === 0) return;
    if (this.pending && this.pending.actor !== actor) void this.flush();
    if (!this.pending) this.pending = { actor, messages: [], paths: new Set() };
    if (!this.pending.messages.includes(message)) this.pending.messages.push(message);
    for (const p of paths) this.pending.paths.add(p);
    if (this.timer) clearTimeout(this.timer);
    if (actor === "claude") void this.flush();
    else {
      this.timer = setTimeout(() => void this.flush(), this.debounceMs);
      this.timer.unref(); // never keep the process alive just for a pending commit
    }
  }

  flush(): Promise<unknown> {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const batch = this.pending;
    this.pending = null;
    if (!batch) return this.queue;
    this.queue = this.queue.then(() => this.commit(batch.actor, batch.messages, [...batch.paths])).catch((e) => {
      console.warn(`[acta] git commit failed: ${(e as Error).message}`);
    });
    return this.queue;
  }

  private async commit(actor: Actor, messages: string[], paths: string[]): Promise<void> {
    // Files can move while git is working (renames, deletes); retry briefly.
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.commitOnce(actor, messages, paths);
      } catch (e) {
        if (attempt >= 3) throw e;
        await new Promise((r) => setTimeout(r, 150 * (attempt + 1)));
      }
    }
  }

  private async commitOnce(actor: Actor, messages: string[], paths: string[]): Promise<void> {
    const relevant = paths.filter((p) => !p.startsWith(".trash/") && !p.startsWith(".git/"));
    const present = relevant.filter((p) => existsSync(join(this.root, p)));
    const missing = relevant.filter((p) => !existsSync(join(this.root, p)));
    // A missing path can only be staged (as a deletion) if git tracks it.
    const trackedMissing = missing.length
      ? (await this.git(["--literal-pathspecs", "ls-files", "-z", "--", ...missing])).split("\0").filter(Boolean)
      : [];
    const toStage = [...present, ...trackedMissing];
    if (toStage.length === 0) return;
    await this.git(["--literal-pathspecs", "add", "-A", "--", ...toStage]);
    const staged = await this.git(["diff", "--cached", "--name-only"]);
    if (!staged.trim()) return;
    const prefix = actor === "claude" ? "Claude: " : actor === "external" ? "External: " : actor === "google" ? "Google Calendar: " : "";
    const subject = messages.length === 1 ? messages[0] : `${messages[0]} (+${messages.length - 1} more)`;
    const body = messages.length > 1 ? `\n\n${messages.map((m) => `- ${m}`).join("\n")}` : "";
    const name = AUTHORS[actor];
    await this.git(["commit", "-q", "-m", `${prefix}${subject}${body}`], {
      GIT_AUTHOR_NAME: name,
      GIT_AUTHOR_EMAIL: "acta@localhost",
      GIT_COMMITTER_NAME: name,
      GIT_COMMITTER_EMAIL: "acta@localhost",
    });
    if (!this.onCommit) return;
    const hash = (await this.git(["rev-parse", "HEAD"])).trim();
    try {
      await this.onCommit({ hash, actor, messages, at: new Date().toISOString() });
    } catch (e) {
      console.warn(`[acta] after-commit hook failed: ${(e as Error).message}`);
    }
  }

  /** Path of a file inside the vault's .git folder (for Acta's own state, never committed). */
  gitFile(name: string): string {
    return join(this.root, ".git", name);
  }

  /** The files a commit changed, compared with its parent. */
  async commitFiles(hash: string): Promise<CommitFile[]> {
    const out = await this.git(["diff-tree", "--root", "--no-commit-id", "-r", "-M", "-z", "--name-status", hash]);
    const parts = out.split("\0").filter(Boolean);
    const files: CommitFile[] = [];
    for (let i = 0; i < parts.length; ) {
      const code = parts[i++];
      if (code.startsWith("R")) {
        const oldPath = parts[i++];
        const path = parts[i++];
        files.push({ status: "renamed", path, oldPath });
      } else {
        const path = parts[i++];
        files.push({ status: code === "A" ? "added" : code === "D" ? "deleted" : "modified", path });
      }
    }
    return files;
  }

  /** A file's text at a revision (e.g. "abc123" or "abc123^"), or null if it didn't exist there. */
  async fileAt(rev: string, path: string): Promise<string | null> {
    try {
      return await this.git(["show", `${rev}:${path}`]);
    } catch {
      return null;
    }
  }

  /**
   * Three-way merge of plain text: the change from `base` to `other` applied on top
   * of `current`. Used to take back one change while keeping later edits.
   */
  async merge3(current: string, base: string, other: string): Promise<{ text: string; conflict: boolean }> {
    const dir = await mkdtemp(join(tmpdir(), "acta-merge-"));
    try {
      const [c, b, o] = ["current", "base", "other"].map((n) => join(dir, n));
      await Promise.all([writeFile(c, current), writeFile(b, base), writeFile(o, other)]);
      try {
        return { text: await this.git(["merge-file", "-p", c, b, o]), conflict: false };
      } catch (e) {
        const err = e as { code?: number; stdout?: string };
        // A positive exit code is the number of conflicts; the merged text (with markers) is on stdout.
        if (typeof err.code === "number" && err.code > 0) return { text: err.stdout ?? "", conflict: true };
        throw e;
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  /** Recent commits touching a path (for page history later). */
  async log(limit = 20): Promise<{ hash: string; author: string; date: string; subject: string }[]> {
    if (!this.enabled) return [];
    try {
      const out = await this.git(["log", `-n${limit}`, "--format=%h%x1f%an%x1f%aI%x1f%s"]);
      return out
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((l) => {
          const [hash, author, date, subject] = l.split("\x1f");
          return { hash, author, date, subject };
        });
    } catch {
      return [];
    }
  }
}
