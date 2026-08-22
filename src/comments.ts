// Comment engine: keyword → auto-DM rules, and AI moderation trained from the
// admin panel (reply publicly / send private DM / delete / ignore).
//
// Requires (developer, in the Meta app):
//   - Webhook fields: "feed" (Facebook Page), "comments" (Instagram)
//   - Permissions: pages_manage_engagement + pages_read_user_content (FB),
//     instagram_business_manage_comments (IG)
// Everything is OFF by default until enabled in the admin panel → Comments.
import { DEFAULT_MODELS, generate, type AiProvider } from "./ai.js";
import {
  deleteComment,
  privateReplyToComment,
  replyToComment,
} from "./meta.js";
import { CONFIG } from "./settings.js";
import type { Store } from "./store.js";
import type { BotSettings, MetaCommentValue, Platform } from "./types.js";

const log = (...a: unknown[]) => console.log(new Date().toISOString(), ...a);

interface NormalizedComment {
  commentId: string;
  text: string;
  fromId: string;
  fromName: string;
  postId: string;
}

function normalizeComment(
  value: MetaCommentValue,
  platform: Platform,
): NormalizedComment | null {
  if (platform === "facebook") {
    if (value.item !== "comment" || value.verb !== "add") return null; // ignore edits/removals/likes
    if (!value.comment_id || !value.message) return null;
    return {
      commentId: value.comment_id,
      text: value.message,
      fromId: value.from?.id ?? "",
      fromName: value.from?.name ?? "",
      postId: value.post_id ?? "",
    };
  }
  if (!value.id || !value.text) return null;
  return {
    commentId: value.id,
    text: value.text,
    fromId: value.from?.id ?? "",
    fromName: value.from?.username ?? "",
    postId: value.media?.id ?? "",
  };
}

interface KeywordRule {
  keyword: string;
  dm: string;
  publicReply?: string;
}

/** Parse "keyword | DM message | optional public reply" lines from the panel. */
export function parseKeywordRules(text: string): KeywordRule[] {
  return (text || "")
    .split("\n")
    .map((l) => l.split("|").map((p) => p.trim()))
    .filter((p) => p.length >= 2 && p[0] && p[1])
    .map((p) => ({
      keyword: p[0]!,
      dm: p[1]!,
      publicReply: p[2] || undefined,
    }));
}

export function matchKeywordRule(
  text: string,
  rules: KeywordRule[],
): KeywordRule | null {
  const lower = text.toLowerCase();
  for (const r of rules) {
    const kw = r.keyword.toLowerCase();
    // whole-word match so "plan" doesn't fire on "planning"
    const re = new RegExp(
      `(^|[^\\p{L}\\p{N}])${kw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}($|[^\\p{L}\\p{N}])`,
      "iu",
    );
    if (re.test(lower)) return r;
  }
  return null;
}

const COMMENT_TOOLS = [
  {
    name: "send_private_dm",
    description:
      "Send a private DM to the comment author. Use for negative/complaint comments (offer to resolve personally) or when the answer is personal. Can be used once per comment.",
    schema: {
      type: "object",
      properties: {
        message: { type: "string", description: "The DM text, short and warm" },
      },
      required: ["message"],
    },
  },
  {
    name: "reply_public",
    description:
      "Reply publicly under the comment. Keep it short, warm, on-brand.",
    schema: {
      type: "object",
      properties: {
        message: { type: "string", description: "The public reply text" },
      },
      required: ["message"],
    },
  },
  {
    name: "delete_comment",
    description:
      "Delete the comment. ONLY when the owner's rules allow it (e.g. abusive, spam, or negative comments that were already handled via private DM).",
    schema: { type: "object", properties: {}, required: [] },
  },
  {
    name: "ignore",
    description: "Take no action on this comment.",
    schema: {
      type: "object",
      properties: {
        reason: { type: "string", description: "Why no action is needed" },
      },
      required: [],
    },
  },
];

function commentSystemPrompt(
  s: BotSettings,
  c: NormalizedComment,
  platform: Platform,
): string {
  return `You are ${s.persona_name || "Priya"}, managing comments for Svastha (svastha.fit) on ${platform}.

ABOUT SVASTHA
${s.business_description || CONFIG.business.description}

A user commented on our ${platform === "instagram" ? "post/reel" : "Page post"}:
Author: ${c.fromName || "unknown"}
Comment: "${c.text}"

Decide what to do using the tools. You may use MULTIPLE tools for one comment
(e.g. send_private_dm AND delete_comment for a negative comment). After acting,
reply with a one-line summary of what you did and why.

OWNER'S TRAINED RULES (follow these exactly — they override everything below)
${s.comment_ai_rules || "(none set — use the defaults below)"}

DEFAULTS (when the owner's rules don't cover a case)
- Genuine question about programs → reply_public with a short warm answer + invite to DM us.
- Praise/thanks → reply_public briefly (vary wording, 0-1 emoji).
- Negative comment or complaint → send_private_dm offering to resolve personally${s.comment_allow_delete ? ", then delete_comment" : " (deleting is NOT allowed)"}.
- Abusive/spam → ${s.comment_allow_delete ? "delete_comment" : "ignore"}.
- Unrelated/harmless → ignore.
- Reply in the commenter's language (English/Hindi/Hinglish).
- Never give health/diet advice, never quote prices, never argue publicly.
${s.comment_allow_delete ? "" : "- delete_comment is DISABLED by the owner — never call it."}`;
}

// Module-level in-flight lock: prevents race condition where two simultaneous
// webhook deliveries both pass the async MongoDB seenMessage check before
// either one has committed. Cleared after 60 s (restart-safe via MongoDB dedup).
const processingComments = new Set<string>();

export async function handleCommentEvent(
  value: MetaCommentValue,
  platform: Platform,
  accountId: string,
  store: Store,
): Promise<void> {
  const c = normalizeComment(value, platform);
  if (!c) return;
  if (!c.fromId || c.fromId === accountId) return; // our own comment/reply — never react

  // Fast in-memory lock BEFORE the async MongoDB check to close the race window
  const lockKey = `${accountId}:${c.commentId}`;
  if (processingComments.has(lockKey)) {
    log(`[comment] in-flight duplicate dropped: ${lockKey}`);
    return;
  }
  processingComments.add(lockKey);
  setTimeout(() => processingComments.delete(lockKey), 60_000);

  if (await store.seenMessage(`comment:${c.commentId}`)) return; // dedup (persistent across restarts)

  const s = await store.getSettings();
  if (!s.comments_enabled) return;

  log(`[comment] ${platform} ${c.fromName}: ${c.text.slice(0, 100)}`);
  const actions: string[] = [];

  // 1) Keyword → DM rules take priority (exact, predictable, no AI)
  const rule = matchKeywordRule(
    c.text,
    parseKeywordRules(s.keyword_rules_text ?? ""),
  );
  if (rule) {
    const dmOk = await privateReplyToComment(
      c.commentId,
      rule.dm,
      accountId,
      platform,
    );
    actions.push(
      dmOk
        ? `keyword:${rule.keyword} → dm sent`
        : `keyword:${rule.keyword} → dm FAILED`,
    );
    if (rule.publicReply) {
      const pubOk = await replyToComment(
        c.commentId,
        rule.publicReply,
        accountId,
        platform,
      );
      actions.push(pubOk ? "public reply sent" : "public reply FAILED");
    }
  } else if (s.comment_ai_enabled) {
    // 2) AI moderation
    let dmUsed = false;
    let publicReplySent = false;
    const summary = await generate({
      provider: (s.ai_provider as AiProvider) || "anthropic",
      model:
        s.ai_model ||
        DEFAULT_MODELS[(s.ai_provider as AiProvider) || "anthropic"],
      system: commentSystemPrompt(s, c, platform),
      history: [{ role: "user", content: "Handle this comment now." }],
      tools: COMMENT_TOOLS,
      maxRounds: 3,
      executeTool: async (name, input) => {
        if (name === "send_private_dm") {
          if (dmUsed) return "DM already sent for this comment — do not retry.";
          dmUsed = true; // mark used regardless of success so AI never retries
          const ok = await privateReplyToComment(
            c.commentId,
            String(input.message ?? ""),
            accountId,
            platform,
          );
          if (ok) {
            actions.push("ai: dm sent");
            return "DM sent.";
          }
          // Instagram private replies fail on Reels/ads/story comments —
          // fall back to a public reply so the comment doesn't go unanswered.
          log(
            `[comment] private reply failed for ${c.commentId} — falling back to public reply`,
          );
          if (publicReplySent) {
            actions.push("ai: dm FAILED (public reply already sent)");
            return "DM failed. Public reply was already posted — do not reply again.";
          }
          const fallbackOk = await replyToComment(
            c.commentId,
            String(input.message ?? ""),
            accountId,
            platform,
          );
          if (fallbackOk) publicReplySent = true;
          actions.push(
            fallbackOk
              ? "ai: dm failed → public reply (fallback)"
              : "ai: dm FAILED, public reply fallback also FAILED",
          );
          return fallbackOk
            ? "Private DM not supported — replied publicly instead. Do NOT call reply_public again."
            : "DM failed and public reply fallback also failed.";
        }
        if (name === "reply_public") {
          if (publicReplySent)
            return "Already replied publicly to this comment — do not reply again.";
          const ok = await replyToComment(
            c.commentId,
            String(input.message ?? ""),
            accountId,
            platform,
          );
          if (ok) publicReplySent = true;
          actions.push(ok ? "ai: public reply" : "ai: public reply FAILED");
          return ok ? "Public reply posted." : "Public reply failed.";
        }
        if (name === "delete_comment") {
          if (!s.comment_allow_delete) {
            actions.push("ai: delete BLOCKED (disabled by owner)");
            return "Deleting is disabled by the owner — do not try again.";
          }
          const ok = await deleteComment(c.commentId, accountId, platform);
          actions.push(ok ? "ai: comment deleted" : "ai: delete FAILED");
          return ok ? "Comment deleted." : "Delete failed.";
        }
        actions.push(
          `ai: ignored${input.reason ? ` (${String(input.reason)})` : ""}`,
        );
        return "OK, no action taken.";
      },
    }).catch((err) => {
      log("Comment AI error:", (err as Error).message);
      actions.push(`ai ERROR: ${(err as Error).message.slice(0, 120)}`);
      return null;
    });
    if (summary) actions.push(`ai note: ${summary.slice(0, 200)}`);
  } else {
    actions.push("no rule matched, AI moderation off");
  }

  await store.logCommentAction({
    platform,
    page_id: accountId,
    comment_id: c.commentId,
    post_id: c.postId,
    from_name: c.fromName,
    from_id: c.fromId,
    text: c.text,
    actions,
  });
}
