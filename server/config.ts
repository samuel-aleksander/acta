import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, resolve } from "node:path";

export interface Config {
  vaultPath: string;
  port: number;
  seed: "starter" | "demo";
}

/**
 * Where your notes live is personal, so it comes from (in order):
 * ACTA_VAULT env var, the git-ignored acta.config.json, or ~/Documents/Acta.
 */
export function loadConfig(): Config {
  let file: Partial<Config> = {};
  const path = resolve("acta.config.json");
  if (existsSync(path)) {
    try {
      file = JSON.parse(readFileSync(path, "utf8"));
    } catch (e) {
      throw new Error(`Could not read acta.config.json: ${(e as Error).message}`);
    }
  }
  const expand = (p: string) => {
    const home = p.startsWith("~/") ? resolve(homedir(), p.slice(2)) : p;
    return isAbsolute(home) ? home : resolve(home);
  };
  return {
    vaultPath: expand(process.env.ACTA_VAULT || file.vaultPath || "~/Documents/Acta"),
    port: Number(process.env.ACTA_PORT || file.port || 4317),
    seed: process.env.ACTA_SEED === "demo" ? "demo" : "starter",
  };
}
