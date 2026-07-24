// Loads .env / environment variables and config.yaml. Fails fast on missing settings.
import fs from "node:fs";
import dotenv from "dotenv";
import yaml from "js-yaml";
import type { AppConfig } from "./types.js";

dotenv.config();

const REQUIRED = [
  "VERIFY_TOKEN",
  "PAGE_ACCESS_TOKEN",
  "ANTHROPIC_API_KEY",
  "MONGODB_URI",
  "SALES_WEBHOOK_URL",
  "SUPPORT_WEBHOOK_URL",
] as const;

const OPTIONAL = [
  "APP_SECRET",
  "NOTIFY_WEBHOOK_URL",
  "ADMIN_KEY",
  "CLAUDE_MODEL",
  "DB_NAME",
  "PORT",
] as const;

type EnvKey = (typeof REQUIRED)[number] | (typeof OPTIONAL)[number];

export const ENV: Record<EnvKey, string> = Object.fromEntries(
  [...REQUIRED, ...OPTIONAL].map((k) => [k, process.env[k] ?? ""])
) as Record<EnvKey, string>;

const missing = REQUIRED.filter((k) => !ENV[k]);
if (missing.length) {
  console.error(
    `Missing required settings: ${missing.join(", ")} — set them in .env (local) or Railway → Variables.`
  );
  process.exit(1);
}

const configPath = process.env.CONFIG_PATH || "config.yaml";
if (!fs.existsSync(configPath)) {
  console.error("config.yaml not found.");
  process.exit(1);
}

export const CONFIG = yaml.load(fs.readFileSync(configPath, "utf8")) as AppConfig;

for (const key of ["business", "behavior"] as const) {
  if (!CONFIG[key]) {
    console.error(`config.yaml is missing the '${key}' section.`);
    process.exit(1);
  }
}
