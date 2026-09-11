// Loads .env / environment variables and config.yaml. Fails fast on missing settings.
import fs from "node:fs";
import dotenv from "dotenv";
import yaml from "js-yaml";
import type { AppConfig } from "./types.js";

dotenv.config();

const REQUIRED = [
  "VERIFY_TOKEN",
  "ANTHROPIC_API_KEY",
  "MONGODB_URI",
  "SALES_WEBHOOK_URL",
  "SUPPORT_WEBHOOK_URL",
] as const;

const OPTIONAL = [
  "PAGE_TOKENS",
  "APP_SECRET",
  "IG_APP_SECRET",
  "NOTIFY_WEBHOOK_URL",
  "ADMIN_KEY",
  "CLAUDE_MODEL",
  "DB_NAME",
  "PORT",
  // Svastha app customer lookup (see src/customer.ts for the API contract)
  "CUSTOMER_API_URL",
  "CUSTOMER_API_KEY",
  // OpenAI (optional — enables the provider switch in the admin panel)
  "OPENAI_API_KEY",
  // Public URL of this service; enables the keep-alive self-ping on hosting
  // tiers that sleep when idle (a sleeping app misses Meta webhooks).
  "SELF_URL",
  // Shared brain (see src/brain.ts). With these unset the bot runs off config.yaml
  // exactly as before; with them set, its prompt comes from the published brain.
  "BRAIN_URL",
  "BRAIN_API_KEY",
  "BRAIN_CHANNEL",
] as const;

type EnvKey = (typeof REQUIRED)[number] | (typeof OPTIONAL)[number];

export const ENV: Record<EnvKey, string> = Object.fromEntries(
  [...REQUIRED, ...OPTIONAL].map((k) => [k, process.env[k] ?? ""]),
) as Record<EnvKey, string>;

const missing = REQUIRED.filter((k) => !ENV[k]);
if (missing.length) {
  console.error(
    `Missing required settings: ${missing.join(", ")} — set them in .env (local) or Railway → Variables.`,
  );
  process.exit(1);
}

/**
 * Access tokens per connected account.
 * PAGE_TOKENS is a JSON object mapping each Facebook Page ID / Instagram account ID
 * to its access token, e.g. {"1234567890":"EAA...","9876543210":"EAA..."}.
 */
export const PAGE_TOKENS: Record<string, string> = (() => {
  if (!ENV.PAGE_TOKENS) {
    console.error(
      "PAGE_TOKENS is required. Set it as a JSON map of page/IG-account ID → token.\n" +
        `Example: PAGE_TOKENS={"<page_id>":"<token>","<ig_account_id>":"<token>"}`,
    );
    process.exit(1);
  }
  try {
    const parsed = JSON.parse(ENV.PAGE_TOKENS) as Record<string, string>;
    if (typeof parsed !== "object" || Array.isArray(parsed))
      throw new Error("not an object");
    return parsed;
  } catch (err) {
    console.error(
      `PAGE_TOKENS is not valid JSON (${(err as Error).message}). ` +
        `Expected e.g. {"<page_id>":"<token>","<ig_account_id>":"<token>"}`,
    );
    process.exit(1);
  }
})();

const configPath = process.env.CONFIG_PATH || "config.yaml";
if (!fs.existsSync(configPath)) {
  console.error("config.yaml not found.");
  process.exit(1);
}

export const CONFIG = yaml.load(
  fs.readFileSync(configPath, "utf8"),
) as AppConfig;

for (const key of ["business", "behavior"] as const) {
  if (!CONFIG[key]) {
    console.error(`config.yaml is missing the '${key}' section.`);
    process.exit(1);
  }
}
