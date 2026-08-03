// Svastha Chat Lead Bot — Meta (Facebook Page + Instagram) DM booking assistant.
// Dev: npm run dev · Production: npm run build && npm start
import crypto from "node:crypto";
import express, { type Request, type Response } from "express";
import { generateAndSendReply } from "./bot.js";
import { CONFIG, ENV, PAGE_TOKENS } from "./settings.js";
import { Store } from "./store.js";
import type {
  BotSettings,
  MetaMessagingEvent,
  MetaWebhookBody,
  Platform,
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
app.use(express.urlencoded({ extended: true })); // for the /admin settings form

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

// ── Anti-double-reply: debounce + per-sender lock ────────────────────
// Customers often send several short messages in a row, and Instagram can
// deliver the same message through two different event shapes. Instead of
// replying to each event, we wait DEBOUNCE_MS after the LAST message from a
// sender and generate exactly ONE reply from the full history. A per-sender
// lock prevents two generations running in parallel.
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
    // a reply is already being generated — run once more after it finishes
    rerunAfter.add(senderId);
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

  // Instagram API with Instagram Login can deliver new messages as message_edit
  // with num_edit=0 — usually a DUPLICATE of the normal message event. We don't
  // store any text for it; we only (re)schedule a debounced reply, which is a
  // no-op if the real message was already handled and answered.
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

  // Debounced: one reply per burst of messages (see scheduleReply above)
  scheduleReply(senderId, platform, accountId);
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

// ── Save bot settings from the admin form ───────────────────────────
app.post("/admin/settings", async (req: Request, res: Response) => {
  if (!ENV.ADMIN_KEY || req.query.key !== ENV.ADMIN_KEY) {
    res.sendStatus(403);
    return;
  }
  const b = req.body as Record<string, string>;
  const settings: BotSettings = {
    persona_name: (b.persona_name ?? "").trim(),
    intro_line: (b.intro_line ?? "").trim(),
    business_description: (b.business_description ?? "").trim(),
    offerings: (b.offerings ?? "").trim(),
    faqs_text: (b.faqs_text ?? "").trim(),
    extra_rules: (b.extra_rules ?? "").trim(),
    tone: (b.tone ?? "").trim(),
    languages: (b.languages ?? "").trim(),
  };
  await store.saveSettings(settings);
  log("Bot settings updated from /admin");
  res.redirect(
    `/admin?key=${encodeURIComponent(req.query.key as string)}&saved=1`,
  );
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
  const [stats, leads, flags, users, settings] = await Promise.all([
    store.stats(),
    store.recentLeads(),
    store.recentFlags(),
    store.listUsers(),
    store.getSettings(),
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
    <h2>${esc(CONFIG.business.name)} — Dashboard</h2>
    ${req.query.saved ? '<p style="background:#d4f7dc;border:1px solid #7bd68f;padding:8px 12px;border-radius:6px">✅ Settings saved — the bot uses them from the next message onward.</p>' : ""}
    <p>Total: ${stats.leads} bookings · ${stats.flags} human flags · ${stats.messages} messages</p>

    <h3>🧠 Bot knowledge &amp; rules <span style="font-weight:normal;font-size:13px;color:#666">(edit and save — no developer needed; empty fields fall back to the built-in defaults)</span></h3>
    <form method="POST" action="/admin/settings?key=${encodeURIComponent(req.query.key as string)}" style="background:#fafafa;border:1px solid #e2e2e2;border-radius:8px;padding:16px;margin-bottom:32px">
      <style>
        .frow{margin-bottom:12px}
        .frow label{display:block;font-weight:600;font-size:13px;margin-bottom:4px}
        .frow small{color:#777;font-weight:normal}
        .frow input,.frow textarea{width:100%;box-sizing:border-box;padding:8px;border:1px solid #ccc;border-radius:5px;font-family:inherit;font-size:14px}
      </style>
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:0 16px">
        <div class="frow"><label>Assistant name</label>
          <input name="persona_name" value="${esc(settings.persona_name)}" placeholder="Priya" /></div>
        <div class="frow"><label>Tone</label>
          <input name="tone" value="${esc(settings.tone)}" placeholder="warm, encouraging, professional" /></div>
      </div>
      <div class="frow"><label>Intro line <small>— how she introduces herself in the first message. Note: Meta policy expects some hint that it's automated; removing it entirely is at your own risk.</small></label>
        <input name="intro_line" value="${esc(settings.intro_line)}" placeholder="Hi! Priya this side from Team Svastha 😊 (main aapki virtual assistant hoon)" /></div>
      <div class="frow"><label>Languages</label>
        <input name="languages" value="${esc(settings.languages)}" placeholder="English and Hindi/Hinglish — always mirror the customer's latest message" /></div>
      <div class="frow"><label>About the business <small>— the bot only knows what is written here</small></label>
        <textarea name="business_description" rows="5" placeholder="(currently using config.yaml default)">${esc(settings.business_description)}</textarea></div>
      <div class="frow"><label>Programs / offerings</label>
        <textarea name="offerings" rows="4" placeholder="(currently using config.yaml default)">${esc(settings.offerings)}</textarea></div>
      <div class="frow"><label>FAQs <small>— one per line, format: Question | Answer</small></label>
        <textarea name="faqs_text" rows="6" placeholder="What is the price? | Pricing depends on the program — the team explains on the free call.">${esc(settings.faqs_text)}</textarea></div>
      <div class="frow"><label>Extra rules <small>— anything else the bot must follow, in plain English/Hinglish</small></label>
        <textarea name="extra_rules" rows="4" placeholder="e.g. During Diwali week, mention the special program. Never promise weight-loss numbers.">${esc(settings.extra_rules)}</textarea></div>
      <button type="submit" style="background:#1877f2;color:#fff;border:none;padding:8px 20px;border-radius:5px;font-size:15px;cursor:pointer">Save settings</button>
    </form>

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
