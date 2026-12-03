// Google sign-in for Acta (OAuth "installed app" flow with PKCE, loopback redirect).
// The refresh token is kept in the macOS Keychain (or a 0600 file elsewhere), never
// in the vault or the code repo. Acta asks for full access only to the calendars it
// creates, and read-only access to your other calendars so it can show them.
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, platform } from "node:os";
import { dirname, join } from "node:path";

/** Acta may only change calendars it created itself. */
export const SCOPE = "https://www.googleapis.com/auth/calendar.app.created";
/** Read-only: show events from your other calendars, and list them so you can pick. */
export const READ_SCOPES = [
  "https://www.googleapis.com/auth/calendar.events.readonly",
  "https://www.googleapis.com/auth/calendar.calendarlist.readonly",
];
const REQUESTED = [SCOPE, ...READ_SCOPES];

export function appSupportDir(): string {
  return platform() === "darwin" ? join(homedir(), "Library", "Application Support", "Acta") : join(homedir(), ".config", "acta");
}

export class GoogleAuthError extends Error {
  constructor(
    message: string,
    public needsReconnect = false,
  ) {
    super(message);
  }
}

interface ClientInfo {
  client_id: string;
  client_secret?: string;
}

interface StoredToken {
  refresh_token: string;
  scope: string;
}

// ---------------------------------------------------------------- token storage

const KEYCHAIN_SERVICE = "acta.google.calendar";

function run(cmd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, (err, stdout, stderr) => (err ? reject(new Error(stderr || err.message)) : resolve(stdout)));
  });
}

/** Keychain on macOS, a private file elsewhere. One entry per vault. */
class TokenStore {
  constructor(private account: string) {}

  private get file() {
    return join(appSupportDir(), `google-token-${this.account}.json`);
  }

  async get(): Promise<StoredToken | null> {
    try {
      const raw =
        platform() === "darwin"
          ? await run("security", ["find-generic-password", "-a", this.account, "-s", KEYCHAIN_SERVICE, "-w"])
          : await readFile(this.file, "utf8");
      return JSON.parse(raw.trim()) as StoredToken;
    } catch {
      return null;
    }
  }

  async set(token: StoredToken): Promise<void> {
    const raw = JSON.stringify(token);
    if (platform() === "darwin") {
      await run("security", ["add-generic-password", "-U", "-a", this.account, "-s", KEYCHAIN_SERVICE, "-l", "Acta – Google Calendar", "-w", raw]);
    } else {
      await mkdir(dirname(this.file), { recursive: true });
      await writeFile(this.file, raw, { mode: 0o600 });
    }
  }

  async clear(): Promise<void> {
    try {
      if (platform() === "darwin") await run("security", ["delete-generic-password", "-a", this.account, "-s", KEYCHAIN_SERVICE]);
      else await rm(this.file, { force: true });
    } catch {
      /* already gone */
    }
  }
}

// ---------------------------------------------------------------- auth

export class GoogleAuth {
  private store: TokenStore;
  private access: { token: string; expires: number } | null = null;
  private pending = new Map<string, { verifier: string; redirect: string; at: number }>();

  constructor(
    vaultPath: string,
    readonly clientPath = process.env.ACTA_GOOGLE_CLIENT || join(appSupportDir(), "google-client.json"),
  ) {
    this.store = new TokenStore(createHash("sha256").update(vaultPath).digest("hex").slice(0, 16));
  }

  configured(): boolean {
    return existsSync(this.clientPath);
  }

  async connected(): Promise<boolean> {
    return (await this.store.get()) !== null;
  }

  /** True when you allowed Acta to read your other calendars. */
  async canReadCalendars(): Promise<boolean> {
    const granted = new Set((await this.store.get())?.scope.split(" ") ?? []);
    return READ_SCOPES.every((x) => granted.has(x));
  }

  private async client(): Promise<ClientInfo> {
    if (!this.configured()) {
      throw new GoogleAuthError(`No Google OAuth client found. Save the "Desktop app" client JSON from Google Cloud as ${this.clientPath}.`);
    }
    const raw = JSON.parse(await readFile(this.clientPath, "utf8"));
    const info = (raw.installed ?? raw.web) as ClientInfo | undefined;
    if (!info?.client_id) throw new GoogleAuthError("The Google client file doesn't look like an OAuth client JSON (no client_id).");
    if (!raw.installed) throw new GoogleAuthError('The Google client must be of type "Desktop app".');
    return info;
  }

  /** URL to send the user to. The redirect comes back to this server. */
  async authUrl(redirect: string): Promise<string> {
    const { client_id } = await this.client();
    const state = randomBytes(16).toString("hex");
    const verifier = randomBytes(32).toString("base64url");
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    for (const [k, v] of this.pending) if (Date.now() - v.at > 15 * 60_000) this.pending.delete(k);
    this.pending.set(state, { verifier, redirect, at: Date.now() });
    const q = new URLSearchParams({
      client_id,
      redirect_uri: redirect,
      response_type: "code",
      scope: REQUESTED.join(" "),
      access_type: "offline",
      prompt: "consent", // always return a refresh token
      include_granted_scopes: "false",
      state,
      code_challenge: challenge,
      code_challenge_method: "S256",
    });
    return `https://accounts.google.com/o/oauth2/v2/auth?${q}`;
  }

  /** Handle the redirect: exchange the code, check the scope, store the refresh token. */
  async finish(code: string, state: string): Promise<void> {
    const p = this.pending.get(state);
    if (!p) throw new GoogleAuthError("This sign-in link expired or wasn't started here. Click Connect again.");
    this.pending.delete(state);
    const { client_id, client_secret } = await this.client();
    const res = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        code,
        client_id,
        ...(client_secret ? { client_secret } : {}),
        redirect_uri: p.redirect,
        grant_type: "authorization_code",
        code_verifier: p.verifier,
      }),
    });
    const data = (await res.json()) as { access_token?: string; refresh_token?: string; expires_in?: number; scope?: string; error_description?: string; error?: string };
    if (!res.ok || !data.refresh_token) throw new GoogleAuthError(`Google sign-in failed: ${data.error_description ?? data.error ?? "no refresh token returned"}`);
    const scopes = new Set((data.scope ?? "").split(" ").filter(Boolean));
    // Google lets you untick the read-only permissions; Acta then just doesn't show
    // your other calendars. Anything beyond what was asked is refused.
    if (!scopes.has(SCOPE) || [...scopes].some((x) => !REQUESTED.includes(x))) {
      await this.revoke(data.refresh_token);
      throw new GoogleAuthError(
        scopes.has(SCOPE)
          ? `Google granted different permissions than requested (${[...scopes].join(", ")}). Nothing was saved.`
          : "Acta needs permission to manage the calendars it creates. Connect again and leave that box ticked.",
      );
    }
    await this.store.set({ refresh_token: data.refresh_token, scope: [...scopes].join(" ") });
    this.access = { token: data.access_token!, expires: Date.now() + ((data.expires_in ?? 3600) - 60) * 1000 };
  }

  /** A valid access token, refreshed when needed. */
  async accessToken(force = false): Promise<string> {
    if (!force && this.access && this.access.expires > Date.now()) return this.access.token;
    const stored = await this.store.get();
    if (!stored) throw new GoogleAuthError("Google Calendar isn't connected.", true);
    const { client_id, client_secret } = await this.client();
    const res = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id, ...(client_secret ? { client_secret } : {}), refresh_token: stored.refresh_token, grant_type: "refresh_token" }),
    });
    const data = (await res.json()) as { access_token?: string; expires_in?: number; error?: string };
    if (!res.ok || !data.access_token) {
      if (data.error === "invalid_grant") {
        // Revoked, or the OAuth app is still in "Testing" (tokens expire after 7 days).
        await this.store.clear();
        throw new GoogleAuthError(
          'Google revoked access. Reconnect Google Calendar. If this keeps happening weekly, publish the OAuth app ("In production") in Google Cloud.',
          true,
        );
      }
      throw new GoogleAuthError(`Couldn't refresh Google access: ${data.error ?? res.statusText}`);
    }
    this.access = { token: data.access_token, expires: Date.now() + ((data.expires_in ?? 3600) - 60) * 1000 };
    return data.access_token;
  }

  private async revoke(token: string): Promise<void> {
    try {
      await fetch(`https://oauth2.googleapis.com/revoke?token=${encodeURIComponent(token)}`, { method: "POST" });
    } catch {
      /* best effort */
    }
  }

  async disconnect(): Promise<void> {
    const stored = await this.store.get();
    if (stored) await this.revoke(stored.refresh_token);
    await this.store.clear();
    this.access = null;
  }
}
