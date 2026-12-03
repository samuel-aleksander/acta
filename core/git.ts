import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Actor } from "./types.ts";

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

  constructor(
    private root: string,
    private debounceMs = 30_000,
  ) {}

  private git(args: string[], env: Record<string, string> = {}): Promise<string> {
    return new Promise((resolve, reject) => {
      execFile("git", args, { cwd: this.root, env: { ...process.env, ...env } }, (err, stdout, stderr) => {
        if (err) reject(new Error(stderr || err.message));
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
