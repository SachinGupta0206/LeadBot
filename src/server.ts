// Svastha Chat Lead Bot — Meta (Facebook Page + Instagram) DM booking assistant.
// Dev: npm run dev · Production: npm run build && npm start
import crypto from "node:crypto";
import express, { type Request, type Response } from "express";
import { adminRouter } from "./admin.js";
import { generateAndSendReply } from "./bot.js";
import { handleCommentEvent } from "./comments.js";
import { sendText } from "./meta.js";
import { CONFIG, ENV } from "./settings.js";
import { Store } from "./store.js";
import type { MetaMessagingEvent, MetaWebhookBody, Platform } from "./types.js";

const store = new Store(ENV.MONGODB_URI, ENV.DB_NAME || "svastha_chatbot");
const app = express();
const startedAt = new Date();

interface RawBodyRequest extends Request {
  rawBody?: Buffer;
}

// Keep raw body for webhook signature verification
app.use(
  express.json({
    verify: (req, _res, buf) => {
      (req as RawBodyRequest).rawBody = buf;
    },
  }),
);

const log = (...a: unknown[]) => console.log(new Date().toISOString(), ...a);

// ── Meta webhook verification handshake ─────────────────────────────
app.get("/webhook", (req: Request, res: Response) => {
  if (
    req.query["hub.mode"] === "subscribe" &&
    req.query["hub.verify_token"] === ENV.VERIFY_TOKEN
  ) {
    res.type("text/plain").send(req.query["hub.challenge"]);
    return;
  }
  res.sendStatus(403);
});

/**
 * Verify X-Hub-Signature-256. Facebook events are signed with the Facebook app
 * secret; Instagram events with the separate Instagram app secret. Accept either.
 */
function validSignature(req: RawBodyRequest): boolean {
  const secrets = [ENV.APP_SECRET, ENV.IG_APP_SECRET].filter(Boolean);
  if (!secrets.length) return true; // signature checking disabled (dev only)
  const sig = req.get("X-Hub-Signature-256") ?? "";
  if (!sig.startsWith("sha256=") || !req.rawBody) return false;
  const provided = Buffer.from(sig.slice(7));
  return secrets.some((secret) => {
    const expected = Buffer.from(
      crypto.createHmac("sha256", secret).update(req.rawBody!).digest("hex"),
    );
    try {
      return crypto.timingSafeEqual(expected, provided);
    } catch {
      return false;
    }
  });
}

// ── Incoming events ─────────────────────────────────────────────────
app.post("/webhook", (req: Request, res: Response) => {
  const body = req.body as MetaWebhookBody;
  const platform: Platform =
    body.object === "instagram" ? "instagram" : "facebook";
  if (!validSignature(req as RawBodyRequest)) {
    log(
      `Invalid webhook signature — dropping ${platform} event. ` +
        (platform === "instagram" && !ENV.IG_APP_SECRET
          ? "IG_APP_SECRET is not set — Instagram signs with its own app secret."
          : "Check APP_SECRET / IG_APP_SECRET match the Meta app settings."),
    );
    res.sendStatus(403);
    return;
  }
  log(`[webhook] object=${body.object} entries=${body.entry?.length ?? 0}`);
  for (const entry of body.entry ?? []) {
    // entry.id = the Page ID (facebook) or IG account ID (instagram) this event belongs to
    const accountId = entry.id ?? "";

    // Facebook / old Instagram API: DM events in entry.messaging[]
    for (const event of entry.messaging ?? []) {
      handleEvent(event, platform, accountId).catch((err) =>
        log("handleEvent error:", err),
      );
    }

    // entry.changes[]: IG DMs ("messages"), FB comments ("feed"), IG comments ("comments")
    for (const change of entry.changes ?? []) {
      if (change.field === "messages" && change.value) {
        handleEvent(change.value, platform, accountId).catch((err) =>
          log("handleEvent error (changes):", err),
        );
      } else if (change.field === "feed" || change.field === "comments") {
        if (change.value) {
          handleCommentOnce(change.value, platform, accountId);
        }
      }
    }
  }
  res.json({ status: "ok" });
});

// ── Comment dedup: in-memory guard against duplicate event deliveries ───────
// Meta can deliver the same comment via both "feed" and "comments" change fields,
// or re-send events on retry. We guard at the server level before hitting MongoDB.
const handlingComments = new Set<string>();

function handleCommentOnce(
  value: import("./types.js").MetaCommentValue,
  platform: Platform,
  accountId: string,
): void {
  // Extract comment ID from whichever shape arrives
  const commentId: string =
    (value as { comment_id?: string }).comment_id ??
    (value as { id?: string }).id ??
    "";
  if (!commentId) {
    handleCommentEvent(value, platform, accountId, store).catch((err) =>
      log("handleCommentEvent error:", err),
    );
    return;
  }
  const key = `${accountId}:${commentId}`;
  if (handlingComments.has(key)) {
    log(`[comment] duplicate delivery ignored for ${key}`);
    return;
  }
  handlingComments.add(key);
  // Remove after 60 s — enough to absorb Meta retries, won't grow unbounded
  setTimeout(() => handlingComments.delete(key), 60_000);
  handleCommentEvent(value, platform, accountId, store).catch((err) =>
    log("handleCommentEvent error:", err),
  );
}

// ── Anti-double-reply: debounce + per-sender lock ────────────────────
// Customers often send several short messages in a row, and Instagram can
// deliver the same message through two different event shapes. We wait
// DEBOUNCE_MS after the LAST message from a sender and generate exactly ONE
// reply from the full history. A per-sender lock prevents parallel generations.
const DEBOUNCE_MS = 4000;
const pendingTimers = new Map<string, ReturnType<typeof setTimeout>>();
const inFlight = new Set<string>();
const rerunAfter = new Set<string>();

function scheduleReply(
  senderId: string,
  platform: Platform,
  accountId: string,
): void {
  const existing = pendingTimers.get(senderId);
  if (existing) clearTimeout(existing);
  pendingTimers.set(
    senderId,
    setTimeout(() => {
      void fireReply(senderId, platform, accountId);
    }, DEBOUNCE_MS),
  );
}

async function fireReply(
  senderId: string,
  platform: Platform,
  accountId: string,
): Promise<void> {
  pendingTimers.delete(senderId);
  if (inFlight.has(senderId)) {
    rerunAfter.add(senderId); // a reply is being generated — run once more after
    return;
  }
  inFlight.add(senderId);
  try {
    await generateAndSendReply(
      senderId,
      platform,
      accountId,
      store,
      (rid, text) => sendText(rid, text, accountId, platform),
    );
  } catch (err) {
    log(`Failed to generate/send reply for ${senderId}:`, err);
  } finally {
    inFlight.delete(senderId);
    if (rerunAfter.delete(senderId))
      scheduleReply(senderId, platform, accountId);
  }
}

async function handleEvent(
  event: MetaMessagingEvent,
  platform: Platform,
  accountId: string,
): Promise<void> {
  const senderId = event.sender?.id;
  const message = event.message;

  // Instagram can deliver new messages as message_edit(num_edit=0) — usually a
  // duplicate of the normal event. Never store text for it; only (re)schedule a
  // debounced reply, which is a no-op if the real message was already answered.
  if (!message && event.message_edit?.num_edit === 0) {
    if (
      event.message_edit.mid &&
      (await store.seenMessage(event.message_edit.mid))
    )
      return;
    log(
      `[handleEvent] Instagram message_edit(num_edit=0) — scheduling debounced reply only`,
    );
    if (senderId && !(await store.isPaused(senderId))) {
      scheduleReply(senderId, platform, accountId);
    }
    return;
  }

  if (!senderId || !message) return; // delivery receipts, reads, reactions etc.

  if (message.mid && (await store.seenMessage(message.mid))) return; // duplicate delivery

  // Echo = a message sent BY the page (our bot, or a human agent in the inbox)
  if (message.is_echo) {
    // For Instagram we can't rely on app_id to distinguish bot vs human messages —
    // Instagram doesn't set app_id for bot messages, so skip pausing there.
    if (platform === "instagram") return;
    if (!message.app_id) {
      // No app_id → typed by a human in Business Suite → pause bot for this user
      const recipientId = event.recipient?.id;
      if (recipientId) {
        const pauseH = CONFIG.behavior.human_takeover_pause_hours ?? 12;
        await store.pauseUser(recipientId, pauseH);
        log(`Human replied to ${recipientId} — bot paused ${pauseH}h`);
      }
    }
    return;
  }

  let text = message.text;
  if (!text) {
    const kind = message.attachments?.[0]?.type ?? "attachment";
    text = `[customer sent a ${kind}]`;
  }

  if (await store.isPaused(senderId)) {
    log(`User ${senderId} is in human-handling mode — bot stays silent`);
    await store.addMessage(senderId, platform, "user", text);
    return;
  }

  await store.addMessage(senderId, platform, "user", text);
  log(`[${platform}] ${senderId}: ${text.slice(0, 120)}`);

  scheduleReply(senderId, platform, accountId);
}

// ── Status page + owner control panel ───────────────────────────────
app.get("/", (_req: Request, res: Response) => {
  res.send(`<html><body style="font-family:sans-serif;max-width:640px;margin:40px auto">
    <h2>🟢 ${CONFIG.business.name} Chat Bot is running</h2>
    <p>Up since ${startedAt.toISOString()}</p>
    <p>Webhook endpoint: <code>/webhook</code> · Control panel: <code>/admin?key=...</code></p>
  </body></html>`);
});

app.get("/health", (_req: Request, res: Response) => {
  res.json({ ok: true });
});

app.use(adminRouter(store));

// ── Boot ────────────────────────────────────────────────────────────
const PORT = Number(ENV.PORT) || 8000;
store
  .init()
  .then(() =>
    app.listen(PORT, () => log(`Chat Lead Bot listening on port ${PORT}`)),
  )
  .catch((err: Error) => {
    console.error("MongoDB connection failed:", err.message);
    process.exit(1);
  });
