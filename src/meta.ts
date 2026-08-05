// Meta Graph API helpers: DMs, comment replies, private replies, comment deletion.
// Facebook Pages use graph.facebook.com; Instagram (Instagram Login) uses graph.instagram.com.
import { ENV, PAGE_TOKENS } from "./settings.js";
import type { Platform } from "./types.js";

const GRAPH_FB = "https://graph.facebook.com/v23.0";
const GRAPH_IG = "https://graph.instagram.com/v23.0";

const log = (...a: unknown[]) => console.log(new Date().toISOString(), ...a);

export function baseFor(platform: Platform): string {
  return platform === "instagram" ? GRAPH_IG : GRAPH_FB;
}

/** Pick the right access token for the Page / IG account that received the event. */
export function tokenFor(accountId: string): string {
  const token = PAGE_TOKENS[accountId];
  if (!token) {
    throw new Error(
      `No access token configured for account ID ${accountId}. ` +
        `Add it to PAGE_TOKENS (configured IDs: ${Object.keys(PAGE_TOKENS).join(", ") || "none"})`,
    );
  }
  return token;
}

async function graphCall(
  method: "POST" | "DELETE",
  url: string,
  accountId: string,
  body?: Record<string, unknown>,
): Promise<boolean> {
  const sep = url.includes("?") ? "&" : "?";
  const r = await fetch(
    `${url}${sep}access_token=${encodeURIComponent(tokenFor(accountId))}`,
    {
      method,
      headers: body ? { "Content-Type": "application/json" } : {},
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(15000),
    },
  );
  if (!r.ok) {
    log(
      `Graph API ${method} ${url.split("?")[0]} → ${r.status}: ${(await r.text()).slice(0, 300)}`,
    );
    return false;
  }
  return true;
}

/** Send a DM (works for FB Page and IG account). Splits long messages. */
export async function sendText(
  recipientId: string,
  text: string,
  accountId: string,
  platform: Platform,
): Promise<void> {
  const chunks = text.match(/[\s\S]{1,950}/g) ?? [text];
  for (const chunk of chunks) {
    const ok = await graphCall(
      "POST",
      `${baseFor(platform)}/${accountId}/messages`,
      accountId,
      {
        recipient: { id: recipientId },
        messaging_type: "RESPONSE",
        message: { text: chunk },
      },
    );
    if (!ok) throw new Error("Send API failed");
  }
}

/** Public reply to a comment. */
export async function replyToComment(
  commentId: string,
  text: string,
  accountId: string,
  platform: Platform,
): Promise<boolean> {
  return platform === "instagram"
    ? graphCall("POST", `${GRAPH_IG}/${commentId}/replies`, accountId, {
        message: text,
      })
    : graphCall("POST", `${GRAPH_FB}/${commentId}/comments`, accountId, {
        message: text,
      });
}

/** Private DM to the author of a comment (Meta "private replies" — one per comment). */
export async function privateReplyToComment(
  commentId: string,
  text: string,
  accountId: string,
  platform: Platform,
): Promise<boolean> {
  return graphCall(
    "POST",
    `${baseFor(platform)}/${accountId}/messages`,
    accountId,
    {
      recipient: { comment_id: commentId },
      message: { text },
    },
  );
}

/** Delete a comment on our own post/media. */
export async function deleteComment(
  commentId: string,
  accountId: string,
  platform: Platform,
): Promise<boolean> {
  return graphCall("DELETE", `${baseFor(platform)}/${commentId}`, accountId);
}
