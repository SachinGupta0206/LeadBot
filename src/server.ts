// Svastha Chat Lead Bot — Meta (Facebook Page + Instagram) DM booking assistant.
// Dev: npm run dev · Production: npm run build && npm start
import crypto from "node:crypto";
import express, { type Request, type Response } from "express";
import { generateAndSendReply } from "./bot.js";
import { CONFIG, ENV, PAGE_TOKENS } from "./settings.js";
import { Store } from "./store.js";
import type {
  MetaMessagingEvent,
  MetaWebhookBody,
  Platform,
  MetaMessage,
} from "./types.js";

const GRAPH_FB = "https://graph.facebook.com/v23.0";
const GRAPH_IG = "https://graph.instagram.com/v23.0";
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
 * Verify X-Hub-Signature-256.
 * Facebook events are signed with the Facebook app secret; Instagram events
 * are signed with the SEPARATE Instagram app secret (IG_APP_SECRET).
 * We accept either, so both platforms work with one endpoint.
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
    log(
      `[webhook] entry.id=${accountId} platform=${platform} messaging_events=${entry.messaging?.length ?? 0}`,
    );
    // Log full entry for debugging Instagram payload structure
    if (platform === "instagram") {
      log(`[webhook] instagram entry keys: ${Object.keys(entry).join(",")}`);
      log(`[webhook] instagram raw: ${JSON.stringify(entry).slice(0, 500)}`);
    }

    // Facebook / old Instagram API: events in entry.messaging[]
    for (const event of entry.messaging ?? []) {
      handleEvent(event, platform, accountId).catch((err) =>
        log("handleEvent error:", err),
      );
    }

    // Instagram API with Instagram Login: events in entry.changes[].value
    for (const change of entry.changes ?? []) {
      if (change.field === "messages" && change.value) {
        log(`[webhook] instagram changes.messages event`);
        handleEvent(change.value, platform, accountId).catch((err) =>
          log("handleEvent error (changes):", err),
        );
      }
    }
  }
  res.json({ status: "ok" });
});

async function handleEvent(
  event: MetaMessagingEvent,
  platform: Platform,
  accountId: string,
): Promise<void> {
  const senderId = event.sender?.id;
  let message = event.message;

  // Instagram API with Instagram Login sends new messages as message_edit with num_edit=0
  // Treat these as regular messages
  if (!message && event.message_edit?.num_edit === 0) {
    log(
      `[handleEvent] Instagram message_edit(num_edit=0) treated as new message`,
    );
    // Fetch the actual message text via the mid — for now treat as empty trigger
    message = { mid: event.message_edit.mid, text: undefined } as MetaMessage;
  }

  if (!senderId || !message) return; // delivery receipts, reads, reactions etc.

  log(
    `[handleEvent] platform=${platform} accountId=${accountId} senderId=${senderId} is_echo=${message.is_echo ?? false}`,
  );

  if (message.mid && (await store.seenMessage(message.mid))) return; // duplicate delivery

  // Echo = a message sent BY the page (our bot, or a human agent in the inbox)
  if (message.is_echo) {
    log(
      `[DEBUG] Echo message detected - app_id: ${message.app_id}, senderId: ${senderId}, recipientId: ${event.recipient?.id}`,
    );

    // For Instagram, we can't rely on app_id to distinguish bot vs human messages
    // Skip pausing for Instagram echoes since Instagram doesn't properly set app_id for bot messages
    if (platform === "instagram") {
      log(
        `[DEBUG] Ignoring Instagram echo - Instagram doesn't set app_id for bot messages`,
      );
      return;
    }

    // For Facebook, use the original logic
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
    log(`[DEBUG] Checking pause status for ${senderId}`);
    await store.addMessage(senderId, platform, "user", text);
    return;
  }

  await store.addMessage(senderId, platform, "user", text);
  log(`[${platform}] ${senderId}: ${text.slice(0, 120)}`);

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
  }
}

/** Pick the right access token for the Page / IG account that received the message. */
function tokenFor(accountId: string): string {
  const token = PAGE_TOKENS[accountId];
  log(
    `[tokenFor] accountId=${accountId} found=${!!token} knownIds=${Object.keys(PAGE_TOKENS).join(",")}`,
  );
  if (!token) {
    throw new Error(
      `No access token configured for account ID ${accountId}. ` +
        `Add it to PAGE_TOKENS (configured IDs: ${Object.keys(PAGE_TOKENS).join(", ") || "none"})`,
    );
  }
  return token;
}

// ── Send API — Facebook and Instagram use different hosts ───────────
async function sendText(
  recipientId: string,
  text: string,
  accountId: string,
  platform: Platform,
): Promise<void> {
  const base = platform === "instagram" ? GRAPH_IG : GRAPH_FB;
  // IG caps messages at 1000 chars — split long replies
  const chunks = text.match(/[\s\S]{1,950}/g) ?? [text];
  for (const chunk of chunks) {
    const r = await fetch(
      `${base}/${accountId}/messages?access_token=${encodeURIComponent(tokenFor(accountId))}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          recipient: { id: recipientId },
          messaging_type: "RESPONSE",
          message: { text: chunk },
        }),
        signal: AbortSignal.timeout(15000),
      },
    );
    if (!r.ok) {
      const body = await r.text();
      log(
        `Send API error ${r.status} (${platform}, account ${accountId}): ${body}`,
      );
      throw new Error(`Send API ${r.status}`);
    }
  }
}

// ── Reset user (testing) ────────────────────────────────────────────
app.post("/admin/reset-user", async (req: Request, res: Response) => {
  if (!ENV.ADMIN_KEY || req.query.key !== ENV.ADMIN_KEY) {
    res.sendStatus(403);
    return;
  }
  const { sender_id } = req.body as { sender_id?: string };
  if (!sender_id) {
    res.status(400).json({ error: "sender_id required" });
    return;
  }
  await store.resetUser(sender_id);
  log(
    `Reset user ${sender_id} - cleared messages, paused state, and seen_mids`,
  );

  // Verify the reset worked
  const stillPaused = await store.isPaused(sender_id);
  log(`Reset verification: user ${sender_id} paused=${stillPaused}`);

  res.json({
    ok: true,
    message: `User ${sender_id} reset`,
    paused: stillPaused,
  });
});

// ── Status + admin pages ────────────────────────────────────────────
const esc = (s: unknown): string =>
  String(s ?? "").replace(
    /[&<>"]/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c] as string,
  );

app.get("/", (_req: Request, res: Response) => {
  res.send(`<html><body style="font-family:sans-serif;max-width:640px;margin:40px auto">
    <h2>🟢 ${esc(CONFIG.business.name)} Chat Bot is running</h2>
    <p>Up since ${startedAt.toISOString()}</p>
    <p>Webhook endpoint: <code>/webhook</code> · Lead dashboard: <code>/admin?key=...</code></p>
  </body></html>`);
});

app.get("/health", (_req: Request, res: Response) => {
  res.json({ ok: true });
});

app.get("/admin", async (req: Request, res: Response) => {
  if (!ENV.ADMIN_KEY || req.query.key !== ENV.ADMIN_KEY) {
    res.sendStatus(403);
    return;
  }
  const [stats, leads, flags, users] = await Promise.all([
    store.stats(),
    store.recentLeads(),
    store.recentFlags(),
    store.listUsers(),
  ]);
  const fmt = (d: Date) => d.toISOString().slice(0, 16).replace("T", " ");
  const leadRows = leads
    .map(
      (
        l,
      ) => `<tr><td>${fmt(l.ts)}</td><td>${esc(l.type)}</td><td>${esc(l.platform)}</td><td>${esc(l.page_id)}</td>
      <td>${esc(l.data?.name)}</td><td>${esc(l.data?.phone)}</td><td>${esc(l.data?.preferred_time)}</td>
      <td>${l.booked ? "✅ sent" : "⚠️ webhook failed"}</td><td>${esc(l.data?.notes)}</td></tr>`,
    )
    .join("");
  const flagRows = flags
    .map(
      (f) => `<tr><td>${fmt(f.ts)}</td><td>${esc(f.platform)}</td>
      <td>${esc(f.data?.reason)}</td><td>${esc(f.data?.summary)}</td></tr>`,
    )
    .join("");
  const userRows = users
    .map(
      (
        u,
      ) => `<tr><td>${esc(u.sender_id)}</td><td>${esc(u.platform)}</td><td>${u.count}</td><td>${fmt(u.last)}</td>
      <td><button onclick="resetUser('${esc(u.sender_id)}')" style="background:#e53e3e;color:#fff;border:none;padding:4px 10px;border-radius:4px;cursor:pointer">Reset</button></td></tr>`,
    )
    .join("");
  res.send(`<html><head><style>
      body{font-family:sans-serif;max-width:1100px;margin:24px auto;padding:0 12px}
      table{border-collapse:collapse;width:100%;margin-bottom:32px;font-size:14px}
      th,td{border:1px solid #ddd;padding:6px 8px;text-align:left}th{background:#f5f5f5}
    </style></head><body>
    <h2>${esc(CONFIG.business.name)} — Lead Dashboard</h2>
    <p>Total: ${stats.leads} bookings · ${stats.flags} human flags · ${stats.messages} messages</p>
    <h3>Recent bookings</h3>
    <table><tr><th>Time (UTC)</th><th>Type</th><th>Source</th><th>Page/IG ID</th><th>Name</th><th>Phone</th><th>Preferred time</th><th>Webhook</th><th>Notes</th></tr>${leadRows}</table>
    <h3>Flagged for human</h3>
    <table><tr><th>Time (UTC)</th><th>Source</th><th>Reason</th><th>Summary</th></tr>${flagRows}</table>
    <h3>Active users (reset for testing)</h3>
    ${
      users.length === 0
        ? '<p style="color:#999">No conversations yet.</p>'
        : `
    <table><tr><th>Sender ID</th><th>Platform</th><th>Messages</th><th>Last active</th><th>Action</th></tr>${userRows}</table>`
    }
    <h3>Manual reset</h3>
    <form onsubmit="manualReset(event)" style="margin-bottom:32px">
      <input id="rid" placeholder="Sender ID" style="padding:6px;width:300px;border:1px solid #ddd;border-radius:4px" required />
      <button type="submit" style="background:#e53e3e;color:#fff;border:none;padding:6px 14px;border-radius:4px;cursor:pointer;margin-left:8px">Reset User</button>
    </form>
    <script>
      function resetUser(id) {
        if (!confirm('Reset conversation for ' + id + '?')) return;
        fetch('/admin/reset-user?key=${esc(req.query.key as string)}', {
          method: 'POST', headers: {'Content-Type':'application/json'},
          body: JSON.stringify({sender_id: id})
        }).then(r => r.json()).then(d => { alert(d.message); location.reload(); });
      }
      function manualReset(e) {
        e.preventDefault();
        const id = document.getElementById('rid').value.trim();
        if (!id) return;
        if (!confirm('Reset conversation for ' + id + '?')) return;
        fetch('/admin/reset-user?key=${esc(req.query.key as string)}', {
          method: 'POST', headers: {'Content-Type':'application/json'},
          body: JSON.stringify({sender_id: id})
        }).then(r => r.json()).then(d => { alert(d.message); location.reload(); });
      }
    </script>
  </body></html>`);
});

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
