// The shared brain. Identity, voice, guardrails, the programme catalogue, the FAQ and the
// qualification rules all come from one published version that every Svastha bot reads, so
// a change made once reaches WhatsApp, Instagram and Facebook together.
//
// This bot keeps its own tools, its own webhooks and its own booking flow. Only the words
// come from here.
//
// Set BRAIN_URL and BRAIN_API_KEY to switch it on. With them unset the bot behaves exactly
// as it did before, running off config.yaml.
import { ENV } from "./settings.js";

export interface BrainBundle {
  version: string;
  compiledPrompt: string;
  knowledgeBase: string;
  provider: string;
  model: string;
  maxTokens: number;
  channelConfig: {
    label: string;
    offerFocus: string;
    pricePolicy: "state" | "withhold";
    targetChars: number;
    humanHandoff: string;
    collectTestimonials: boolean;
  };
}

let bundle: BrainBundle | null = null;
let etag: string | null = null;
let lastError: string | null = null;
let timer: ReturnType<typeof setInterval> | null = null;

export const brainConfigured = (): boolean =>
  Boolean(ENV.BRAIN_URL && ENV.BRAIN_API_KEY);

/** The current brain, or null when it has never been reached. */
export const getBrain = (): BrainBundle | null => bundle;

export const brainStatus = () => ({
  configured: brainConfigured(),
  version: bundle?.version ?? null,
  channel: bundle?.channelConfig?.label ?? null,
  lastError,
});

async function fetchOnce(channel: string): Promise<void> {
  const url = `${ENV.BRAIN_URL.replace(/\/$/, "")}/v1/brain?channel=${encodeURIComponent(channel)}`;
  const headers: Record<string, string> = {
    Authorization: `Bearer ${ENV.BRAIN_API_KEY}`,
  };
  if (etag) headers["If-None-Match"] = etag;

  const r = await fetch(url, { headers, signal: AbortSignal.timeout(15000) });
  if (r.status === 304) return;
  if (!r.ok) throw new Error(`brain returned ${r.status}`);

  const body = (await r.json()) as BrainBundle;
  const changed = bundle?.version !== body.version;
  bundle = body;
  etag = r.headers.get("etag");
  lastError = null;
  if (changed) console.log(`[brain] version ${body.version} loaded (${channel})`);
}

/**
 * Fetch on boot, then every five minutes.
 *
 * If the brain cannot be reached this does NOT stop the bot — a live Meta webhook that
 * stops answering is worse than a slightly stale prompt. It keeps the last version it had,
 * or falls back to config.yaml if it never got one, and says so loudly in the logs.
 */
export async function startBrain(channel: string): Promise<void> {
  if (!brainConfigured()) {
    console.log("[brain] BRAIN_URL not set — using config.yaml");
    return;
  }
  try {
    await fetchOnce(channel);
  } catch (err) {
    lastError = (err as Error).message;
    console.error(
      `[brain] could not reach the brain at boot (${lastError}) — falling back to config.yaml. ` +
        `The bot is running, but its prompt is not the published one.`,
    );
    notify(`Svastha brain unreachable at boot: ${lastError}. The lead chat bot is running on its local config.yaml prompt.`);
  }

  timer = setInterval(() => {
    fetchOnce(channel).catch((err) => {
      lastError = (err as Error).message;
      console.warn(`[brain] refresh failed, keeping version ${bundle?.version ?? "none"}: ${lastError}`);
    });
  }, 5 * 60 * 1000);
  timer.unref?.();
}

function notify(text: string): void {
  if (!ENV.NOTIFY_WEBHOOK_URL) return;
  fetch(ENV.NOTIFY_WEBHOOK_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text }),
    signal: AbortSignal.timeout(8000),
  }).catch(() => {});
}

/**
 * Fill in the placeholders the brain leaves for the runtime.
 *
 * This bot looks customers up with a tool rather than being handed their record, so
 * {CUSTOMER_DATA} is always the "not found" wording — the model is told to ask for a number
 * and use lookup_customer.
 */
export function renderBrainPrompt(b: BrainBundle): string {
  const istNow = new Date(Date.now() + 5.5 * 60 * 60 * 1000);
  const date = istNow.toISOString().slice(0, 10);
  const time = istNow.toISOString().slice(11, 16);
  const dayName = istNow.toLocaleDateString("en-GB", {
    weekday: "long",
    timeZone: "UTC",
  });

  const values: Record<string, string> = {
    KB: b.knowledgeBase,
    CUSTOMER_DATA:
      "null (this channel does not hand you their record — ask for their registered mobile number and use lookup_customer)",
    TODAY: `${dayName}, ${date}`,
    NOW_TIME: time,
    BUSINESS_FROM: "10:00 am",
    BUSINESS_TO: "7:00 pm",
  };

  // Function replacement, not string replacement: the knowledge base is owner-edited text
  // and a stray $& or $1 in it would otherwise be treated as a substitution pattern.
  return b.compiledPrompt.replace(
    /\{(KB|CUSTOMER_DATA|TODAY|NOW_TIME|BUSINESS_FROM|BUSINESS_TO)\}/g,
    (_m, key: string) => values[key] ?? "",
  );
}
