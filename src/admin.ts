// Owner control panel: dashboard, conversations, comments, automations,
// AI settings, knowledge. Server-rendered — no build step, no framework.
import express, { type Request, type Response, Router } from "express";
import { DEFAULT_MODELS, listModels, type AiProvider } from "./ai.js";
import { CONFIG, ENV } from "./settings.js";
import type { Store } from "./store.js";
import type { BotSettings } from "./types.js";

export interface HealthState {
  lastWebhookAt: Date | null;
  lastReplySentAt: Date | null;
  lastErrorAt: Date | null;
  lastError: string;
  repliesSent: number;
  replyFailures: number;
  tokenStatus: Record<
    string,
    { ok: boolean; error?: string; checkedAt: string }
  >;
}

export function adminRouter(store: Store, health?: HealthState): Router {
  const r = Router();
  r.use(express.urlencoded({ extended: true }));

  const esc = (s: unknown): string =>
    String(s ?? "").replace(
      /[&<>"]/g,
      (c) =>
        ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[
          c
        ] as string,
    );
  const fmt = (d: Date) => {
    // Convert to IST (UTC+5:30) for display
    const date = new Date(d);
    const istOffsetMs = 5.5 * 60 * 60 * 1000;
    const istTime = new Date(date.getTime() + istOffsetMs);
    return istTime.toISOString().slice(0, 16).replace("T", " ");
  };

  // auth for every admin route
  r.use((req, res, next) => {
    if (!ENV.ADMIN_KEY || req.query.key !== ENV.ADMIN_KEY) {
      res.status(403).send("Forbidden — add ?key=YOUR_ADMIN_KEY to the URL");
      return;
    }
    next();
  });

  const NAV: Array<[string, string]> = [
    ["/admin", "📊 Dashboard"],
    ["/admin/health", "❤️ Health"],
    ["/admin/conversations", "💬 Conversations"],
    ["/admin/comments", "📝 Comments"],
    ["/admin/automations", "⚡ Automations"],
    ["/admin/ai", "🤖 AI Settings"],
    ["/admin/knowledge", "🧠 Knowledge"],
  ];

  function page(
    req: Request,
    active: string,
    title: string,
    body: string,
  ): string {
    const key = encodeURIComponent(req.query.key as string);
    const nav = NAV.map(
      ([path, label]) =>
        `<a href="${path}?key=${key}" style="padding:8px 14px;border-radius:6px;text-decoration:none;font-size:14px;${
          path === active ? "background:#1877f2;color:#fff" : "color:#333"
        }">${label}</a>`,
    ).join("");
    return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
    <title>${esc(title)} — Svastha Bot</title><style>
      body{font-family:system-ui,sans-serif;max-width:1150px;margin:0 auto;padding:16px;color:#1a1a1a;background:#fff}
      table{border-collapse:collapse;width:100%;margin-bottom:28px;font-size:13.5px}
      th,td{border:1px solid #e3e3e3;padding:6px 8px;text-align:left;vertical-align:top}
      th{background:#f6f7f8}
      h2{margin:18px 0 6px} h3{margin:22px 0 8px}
      .card{background:#fafbfc;border:1px solid #e6e8ea;border-radius:10px;padding:16px;margin-bottom:20px}
      .frow{margin-bottom:12px}
      .frow label{display:block;font-weight:600;font-size:13px;margin-bottom:4px}
      .frow small{color:#777;font-weight:400}
      .frow input[type=text],.frow textarea,.frow select{width:100%;box-sizing:border-box;padding:8px;border:1px solid #ccc;border-radius:6px;font-family:inherit;font-size:14px}
      .btn{background:#1877f2;color:#fff;border:none;padding:8px 20px;border-radius:6px;font-size:14.5px;cursor:pointer}
      .btn-red{background:#e53e3e}
      .ok{background:#d4f7dc;border:1px solid #7bd68f;padding:8px 12px;border-radius:6px;margin:10px 0}
      .stat{display:inline-block;background:#f0f4ff;border:1px solid #d4defc;border-radius:10px;padding:12px 20px;margin:0 10px 10px 0;text-align:center}
      .stat b{display:block;font-size:22px}
      .pill{display:inline-block;background:#eef;border-radius:10px;padding:1px 8px;margin:1px;font-size:12px}
      nav{display:flex;gap:4px;flex-wrap:wrap;border-bottom:1px solid #eee;padding-bottom:10px;margin-bottom:12px}
    </style></head><body>
    <h2>Svastha Bot — ${esc(title)}</h2>
    <nav>${nav}</nav>
    ${req.query.saved ? '<div class="ok">✅ Saved — active from the next message onward.</div>' : ""}
    ${body}
    </body></html>`;
  }

  /** Save only the posted subset of settings fields. */
  async function saveSubset(
    req: Request,
    fields: (keyof BotSettings)[],
    checkboxes: (keyof BotSettings)[] = [],
  ) {
    const b = req.body as Record<string, string>;
    const patch: Partial<Record<keyof BotSettings, unknown>> = {};
    for (const f of fields) patch[f] = (b[f] ?? "").trim();
    for (const f of checkboxes) patch[f] = b[f] === "on";
    await store.saveSettings(patch as BotSettings);
  }

  // ── Dashboard ─────────────────────────────────────────────────────
  r.get("/admin", async (req: Request, res: Response) => {
    const [stats, leads, flags] = await Promise.all([
      store.stats(),
      store.recentLeads(30),
      store.recentFlags(20),
    ]);
    const s = await store.getSettings();
    const leadRows = leads
      .map(
        (
          l,
        ) => `<tr><td>${fmt(l.ts)}</td><td>${esc(l.type)}</td><td>${esc(l.platform)}</td><td>${esc(l.page_id)}</td>
        <td>${esc(l.data?.name)}</td><td>${esc(l.data?.phone)}</td><td>${esc(l.data?.preferred_time ?? l.data?.issue ?? "")}</td>
        <td>${l.booked ? "✅" : "⚠️ failed"}</td></tr>`,
      )
      .join("");
    const flagRows = flags
      .map(
        (f) =>
          `<tr><td>${fmt(f.ts)}</td><td>${esc(f.platform)}</td><td>${esc(f.data?.reason)}</td><td>${esc(f.data?.summary)}</td></tr>`,
      )
      .join("");
    res.send(
      page(
        req,
        "/admin",
        "Dashboard",
        `<div>
          <span class="stat"><b>${stats.leads}</b>bookings & tickets</span>
          <span class="stat"><b>${stats.flags}</b>human flags</span>
          <span class="stat"><b>${stats.messages}</b>messages</span>
          <span class="stat"><b>${esc(s.ai_provider === "openai" ? "OpenAI" : "Claude")}</b>AI engine</span>
          <span class="stat"><b>${s.comments_enabled ? "ON" : "OFF"}</b>comment automation</span>
        </div>
        <h3>Recent bookings & tickets</h3>
        <table><tr><th>Time (IST)</th><th>Type</th><th>Source</th><th>Page/IG</th><th>Name</th><th>Phone</th><th>Time / Issue</th><th>Webhook</th></tr>${leadRows || "<tr><td colspan=8>None yet</td></tr>"}</table>
        <h3>Flagged for human</h3>
        <table><tr><th>Time (IST)</th><th>Source</th><th>Reason</th><th>Summary</th></tr>${flagRows || "<tr><td colspan=4>None yet</td></tr>"}</table>`,
      ),
    );
  });

  // ── Health ────────────────────────────────────────────────────────
  r.get("/admin/health", async (req: Request, res: Response) => {
    const dbOk = await store.ping();
    const pending = dbOk ? await store.pendingReplyCount() : -1;
    const h = health;
    const ago = (d: Date | null | undefined) => {
      if (!d) return "never";
      const mins = Math.round((Date.now() - new Date(d).getTime()) / 60000);
      return mins < 1
        ? "just now"
        : mins < 60
          ? `${mins} min ago`
          : `${Math.round(mins / 60)} h ago`;
    };
    const tokenRows = Object.entries(h?.tokenStatus ?? {})
      .map(
        ([id, t]) =>
          `<tr><td>${esc(id)}</td><td>${t.ok ? "✅ working" : "❌ NOT WORKING"}</td><td>${esc(t.error ?? "")}</td><td>${esc(t.checkedAt.slice(0, 16).replace("T", " "))}</td></tr>`,
      )
      .join("");
    const warn: string[] = [];
    if (!dbOk) warn.push("Database is not reachable — the bot cannot reply.");
    if (Object.values(h?.tokenStatus ?? {}).some((t) => !t.ok))
      warn.push(
        "One or more Meta access tokens are not working — regenerate them in the Meta app and update PAGE_TOKENS.",
      );
    if (pending > 20)
      warn.push(
        `${pending} replies are queued — the AI or Meta may be failing.`,
      );
    res.send(
      page(
        req,
        "/admin/health",
        "Health",
        `${warn.length ? `<div style="background:#ffe8e8;border:1px solid #ffb3b3;padding:10px 14px;border-radius:8px;margin-bottom:14px"><b>⚠️ Attention</b><ul style="margin:6px 0 0 18px">${warn.map((w) => `<li>${esc(w)}</li>`).join("")}</ul></div>` : `<div class="ok">✅ Everything looks healthy.</div>`}
        <div>
          <span class="stat"><b>${dbOk ? "✅" : "❌"}</b>database</span>
          <span class="stat"><b>${h?.repliesSent ?? 0}</b>replies sent</span>
          <span class="stat"><b>${h?.replyFailures ?? 0}</b>failed attempts</span>
          <span class="stat"><b>${pending < 0 ? "?" : pending}</b>queued now</span>
        </div>
        <table>
          <tr><th>Last message received from Meta</th><td>${esc(ago(h?.lastWebhookAt))}</td></tr>
          <tr><th>Last reply sent</th><td>${esc(ago(h?.lastReplySentAt))}</td></tr>
          <tr><th>Last error</th><td>${h?.lastError ? esc(h.lastError) + " (" + esc(ago(h.lastErrorAt)) + ")" : "none"}</td></tr>
        </table>
        <h3>Meta access tokens</h3>
        <table><tr><th>Page / IG account ID</th><th>Status</th><th>Error</th><th>Checked (UTC)</th></tr>${tokenRows || "<tr><td colspan=4>Not checked yet — refresh in a minute.</td></tr>"}</table>
        <p style="color:#777;font-size:13px">Tokens are re-checked every 6 hours and on restart. If one stops working, your team also gets a notification. Instagram tokens expire about every 60 days — that is the most common reason replies stop.</p>`,
      ),
    );
  });

  // ── Conversations ─────────────────────────────────────────────────
  r.get("/admin/conversations", async (req: Request, res: Response) => {
    const key = encodeURIComponent(req.query.key as string);
    const users = await store.listUsers();
    const sel = (req.query.u as string) || "";
    let transcript = "";
    if (sel) {
      const msgs = await store.getTranscript(sel);
      transcript = `<h3>Chat with ${esc(sel)}</h3>
      <div class="card" style="max-height:480px;overflow-y:auto">${msgs
        .map(
          (m) =>
            `<div style="margin:6px 0;text-align:${m.role === "assistant" ? "right" : "left"}">
             <span style="display:inline-block;max-width:75%;padding:7px 12px;border-radius:14px;background:${
               m.role === "assistant" ? "#d8e9ff" : "#f1f1f1"
             }">${esc(m.content)}</span><br><small style="color:#999">${fmt(m.ts)}</small></div>`,
        )
        .join("")}</div>
      <form method="POST" action="/admin/reset-user?key=${key}" onsubmit="return confirm('Reset this conversation?')">
        <input type="hidden" name="sender_id" value="${esc(sel)}" />
        <button class="btn btn-red">Reset this conversation</button>
      </form>`;
    }
    const rows = users
      .map(
        (
          u,
        ) => `<tr><td><a href="/admin/conversations?key=${key}&u=${encodeURIComponent(u.sender_id)}">${esc(u.sender_id)}</a></td>
        <td>${esc(u.platform)}</td><td>${u.count}</td><td>${fmt(u.last)}</td></tr>`,
      )
      .join("");
    res.send(
      page(
        req,
        "/admin/conversations",
        "Conversations",
        `<table><tr><th>Customer</th><th>Platform</th><th>Messages</th><th>Last active</th></tr>${rows || "<tr><td colspan=4>None yet</td></tr>"}</table>${transcript}`,
      ),
    );
  });

  r.post("/admin/reset-user", async (req: Request, res: Response) => {
    const senderId = (req.body as { sender_id?: string }).sender_id;
    if (senderId) await store.resetUser(senderId);
    // JSON for old fetch()-based callers, redirect for the form
    if (req.get("content-type")?.includes("json")) {
      res.json({ ok: true, message: `User ${senderId} reset` });
    } else {
      res.redirect(
        `/admin/conversations?key=${encodeURIComponent(req.query.key as string)}&saved=1`,
      );
    }
  });

  // ── Comments ──────────────────────────────────────────────────────
  r.get("/admin/comments", async (req: Request, res: Response) => {
    const s = await store.getSettings();
    const logEntries = await store.recentCommentActions(60);
    const key = encodeURIComponent(req.query.key as string);
    const logRows = logEntries
      .map(
        (
          e,
        ) => `<tr><td>${fmt(e.ts)}</td><td>${esc(e.platform)}</td><td>${esc(e.from_name)}</td>
        <td>${esc(e.text.slice(0, 140))}</td><td>${e.actions.map((a) => `<span class="pill">${esc(a)}</span>`).join(" ")}</td></tr>`,
      )
      .join("");
    res.send(
      page(
        req,
        "/admin/comments",
        "Comments",
        `<form method="POST" action="/admin/comments/save?key=${key}" class="card" id="commentsForm">
          <div class="frow" style="display:flex;align-items:center;gap:12px">
            <label style="display:flex;align-items:center;gap:8px;cursor:pointer;margin:0">
              <input type="checkbox" name="comments_enabled" id="cb_comments_enabled"
                ${s.comments_enabled ? "checked" : ""}
                style="width:18px;height:18px;cursor:pointer" />
              <span style="font-weight:600;font-size:14px">Enable comment automation (master switch)</span>
            </label>
            <span id="toggle_status" style="font-size:12px;color:${s.comments_enabled ? "#16a34a" : "#999"}">
              ${s.comments_enabled ? "● ON" : "○ OFF"}
            </span>
          </div>
          <div class="frow" style="margin-top:14px"><label><input type="checkbox" name="comment_ai_enabled" ${s.comment_ai_enabled ? "checked" : ""}/> Let the AI handle comments that don't match a keyword rule</label></div>
          <div class="frow"><label><input type="checkbox" name="comment_allow_delete" ${s.comment_allow_delete ? "checked" : ""}/> Allow the AI to DELETE comments <small>(off = it can only reply & DM)</small></label></div>
          <div class="frow"><label>Train the comment AI <small>— plain language rules; the AI follows these exactly. Example: "If someone posts a negative comment or complaint, send them a personal DM apologising and offering to resolve it, then delete the comment. Never delete questions."</small></label>
          <textarea name="comment_ai_rules" rows="6" placeholder="Write your rules here...">${esc(s.comment_ai_rules)}</textarea></div>
          <button class="btn" type="submit">Save comment settings</button>
          <span id="save_msg" style="margin-left:12px;font-size:13px;color:#16a34a;display:none">✅ Saved!</span>
        </form>
        <p style="color:#777;font-size:13px">⚠️ Requires webhook fields <code>feed</code> (Facebook) + <code>comments</code> (Instagram) and the comment permissions in the Meta app — see CHANGES.md. Until then, no comment events arrive.</p>
        <h3>Activity log</h3>
        <table><tr><th>Time (UTC)</th><th>Platform</th><th>From</th><th>Comment</th><th>Actions taken</th></tr>${logRows || "<tr><td colspan=5>No comment activity yet</td></tr>"}</table>
        <script>
          // Auto-save on checkbox toggle so state is never lost on refresh
          document.getElementById('cb_comments_enabled').addEventListener('change', async function() {
            const status = document.getElementById('toggle_status');
            status.textContent = this.checked ? '● ON' : '○ OFF';
            status.style.color = this.checked ? '#16a34a' : '#999';
            await saveForm();
          });

          async function saveForm() {
            const form = document.getElementById('commentsForm');
            const data = new FormData(form);
            // FormData omits unchecked checkboxes — manually set them to 'off'
            ['comments_enabled','comment_ai_enabled','comment_allow_delete'].forEach(name => {
              if (!data.has(name)) data.set(name, 'off');
            });
            const body = new URLSearchParams(data);
            const res = await fetch('/admin/comments/save?key=${key}', {
              method: 'POST',
              headers: {'Content-Type': 'application/x-www-form-urlencoded'},
              body: body.toString(),
              redirect: 'manual'
            });
            if (res.ok || res.status === 0 || res.type === 'opaqueredirect') {
              const msg = document.getElementById('save_msg');
              msg.style.display = 'inline';
              setTimeout(() => msg.style.display = 'none', 2000);
            }
          }

          // Also intercept the Save button to use AJAX (avoids full page reload)
          document.getElementById('commentsForm').addEventListener('submit', async function(e) {
            e.preventDefault();
            await saveForm();
          });
        </script>`,
      ),
    );
  });

  r.post("/admin/comments/save", async (req: Request, res: Response) => {
    // Handle both "on" (checked) and "off" (explicitly sent by JS for unchecked)
    const b = req.body as Record<string, string>;
    await store.saveSettings({
      comment_ai_rules: (b.comment_ai_rules ?? "").trim(),
      comments_enabled: b.comments_enabled === "on",
      comment_ai_enabled: b.comment_ai_enabled === "on",
      comment_allow_delete: b.comment_allow_delete === "on",
    });
    // AJAX callers get JSON; normal form submit gets redirect
    if (
      req.get("content-type")?.includes("x-www-form-urlencoded") &&
      req.get("accept")?.includes("text/html") &&
      !req.headers["x-requested-with"]
    ) {
      res.redirect(
        `/admin/comments?key=${encodeURIComponent(req.query.key as string)}&saved=1`,
      );
    } else {
      res.json({ ok: true });
    }
  });

  // ── Automations (keyword → DM) ────────────────────────────────────
  r.get("/admin/automations", async (req: Request, res: Response) => {
    const s = await store.getSettings();
    const key = encodeURIComponent(req.query.key as string);
    res.send(
      page(
        req,
        "/admin/automations",
        "Automations",
        `<form method="POST" action="/admin/automations/save?key=${key}" class="card">
          <div class="frow"><label>Keyword → auto-DM rules <small>— one per line:<br>
          <code>keyword | DM message | optional public reply</code><br>
          When someone comments the keyword on any post, they instantly get the DM (and optionally a public reply under their comment). Example:<br>
          <code>PLAN | Hi! 😊 Sending you the plan details right here — quick question first: are you exploring for the first time? | Check your DMs! 📩</code></small></label>
          <textarea name="keyword_rules_text" rows="8" placeholder="PLAN | Hey! Details coming right up... | Check your DM 📩">${esc(s.keyword_rules_text)}</textarea></div>
          <button class="btn">Save automations</button>
        </form>
        <p style="color:#777;font-size:13px">Keyword matching is whole-word and case-insensitive. Comment automation must be enabled on the Comments page for these to fire. The DM opens a conversation — Priya takes over from the customer's first reply.</p>`,
      ),
    );
  });

  r.post("/admin/automations/save", async (req: Request, res: Response) => {
    await saveSubset(req, ["keyword_rules_text"]);
    res.redirect(
      `/admin/automations?key=${encodeURIComponent(req.query.key as string)}&saved=1`,
    );
  });

  // ── AI Settings ───────────────────────────────────────────────────
  r.get("/admin/ai", async (req: Request, res: Response) => {
    const s = await store.getSettings();
    const key = encodeURIComponent(req.query.key as string);
    const provider: AiProvider =
      s.ai_provider === "openai" ? "openai" : "anthropic";
    const openaiConfigured = Boolean(ENV.OPENAI_API_KEY);
    res.send(
      page(
        req,
        "/admin/ai",
        "AI Settings",
        `<form method="POST" action="/admin/ai/save?key=${key}" class="card">
          <div class="frow"><label>AI provider</label>
            <select name="ai_provider" id="prov" onchange="loadModels()">
              <option value="anthropic" ${provider === "anthropic" ? "selected" : ""}>Claude (Anthropic)</option>
              <option value="openai" ${provider === "openai" ? "selected" : ""} ${openaiConfigured ? "" : "disabled"}>OpenAI${openaiConfigured ? "" : " — add OPENAI_API_KEY in Render first"}</option>
            </select></div>
          <div class="frow"><label>Model <small>— fetched live from the provider; leave "default" if unsure</small></label>
            <select name="ai_model" id="model"><option value="">Loading…</option></select></div>
          <button class="btn">Save AI settings</button>
        </form>
        <p style="color:#777;font-size:13px">Current: <b>${esc(provider)}</b> / <b>${esc(s.ai_model || "default (" + DEFAULT_MODELS[provider] + ")")}</b>. Both DM replies and comment AI use this engine. Switching takes effect on the next message — no redeploy.</p>
        <script>
          const savedModel = ${JSON.stringify(s.ai_model || "")};
          async function loadModels() {
            const prov = document.getElementById('prov').value;
            const sel = document.getElementById('model');
            sel.innerHTML = '<option value="">Loading…</option>';
            const r = await fetch('/admin/api/models?key=${key}&provider=' + prov);
            const models = await r.json();
            sel.innerHTML = '<option value="">default</option>' + models.map(m =>
              '<option value="' + m + '"' + (m === savedModel ? ' selected' : '') + '>' + m + '</option>').join('');
            if (!models.length) sel.innerHTML += '<option disabled>(could not fetch — API key missing?)</option>';
          }
          loadModels();
        </script>`,
      ),
    );
  });

  r.get("/admin/api/models", async (req: Request, res: Response) => {
    const provider: AiProvider =
      req.query.provider === "openai" ? "openai" : "anthropic";
    res.json(await listModels(provider));
  });

  r.post("/admin/ai/save", async (req: Request, res: Response) => {
    const b = req.body as Record<string, string>;
    await store.saveSettings({
      ai_provider: b.ai_provider === "openai" ? "openai" : "anthropic",
      ai_model: (b.ai_model ?? "").trim(),
    });
    res.redirect(
      `/admin/ai?key=${encodeURIComponent(req.query.key as string)}&saved=1`,
    );
  });

  // ── Knowledge (existing settings form) ────────────────────────────
  r.get("/admin/knowledge", async (req: Request, res: Response) => {
    const s = await store.getSettings();
    const key = encodeURIComponent(req.query.key as string);
    res.send(
      page(
        req,
        "/admin/knowledge",
        "Knowledge & Rules",
        `<form method="POST" action="/admin/knowledge/save?key=${key}" class="card">
          <div style="display:grid;grid-template-columns:1fr 1fr;gap:0 16px">
            <div class="frow"><label>Assistant name</label>
              <input type="text" name="persona_name" value="${esc(s.persona_name)}" placeholder="Priya" /></div>
            <div class="frow"><label>Tone</label>
              <input type="text" name="tone" value="${esc(s.tone)}" placeholder="warm, encouraging, professional" /></div>
          </div>
          <div class="frow"><label>Intro line <small>— first-message introduction. Meta policy expects a hint that it's automated; removing it is at your own risk.</small></label>
            <input type="text" name="intro_line" value="${esc(s.intro_line)}" placeholder="Hi! Priya this side from Team Svastha 😊 (main aapki virtual assistant hoon)" /></div>
          <div class="frow"><label>Languages</label>
            <input type="text" name="languages" value="${esc(s.languages)}" placeholder="English and Hindi/Hinglish — mirror the customer's latest message" /></div>
          <div class="frow"><label>About the business <small>— the bot only knows what is written here</small></label>
            <textarea name="business_description" rows="5" placeholder="(currently using config.yaml default)">${esc(s.business_description)}</textarea></div>
          <div class="frow"><label>Programs / offerings</label>
            <textarea name="offerings" rows="4" placeholder="(currently using config.yaml default)">${esc(s.offerings)}</textarea></div>
          <div class="frow"><label>FAQs <small>— one per line: Question | Answer</small></label>
            <textarea name="faqs_text" rows="6">${esc(s.faqs_text)}</textarea></div>
          <div class="frow"><label>Extra rules <small>— anything else the bot must follow</small></label>
            <textarea name="extra_rules" rows="4">${esc(s.extra_rules)}</textarea></div>
          <button class="btn">Save knowledge</button>
        </form>`,
      ),
    );
  });

  r.post("/admin/knowledge/save", async (req: Request, res: Response) => {
    await saveSubset(req, [
      "persona_name",
      "intro_line",
      "tone",
      "languages",
      "business_description",
      "offerings",
      "faqs_text",
      "extra_rules",
    ]);
    res.redirect(
      `/admin/knowledge?key=${encodeURIComponent(req.query.key as string)}&saved=1`,
    );
  });

  // legacy endpoint kept for compatibility
  r.post("/admin/settings", async (req: Request, res: Response) => {
    await saveSubset(req, [
      "persona_name",
      "intro_line",
      "tone",
      "languages",
      "business_description",
      "offerings",
      "faqs_text",
      "extra_rules",
    ]);
    res.redirect(
      `/admin/knowledge?key=${encodeURIComponent(req.query.key as string)}&saved=1`,
    );
  });

  return r;
}

export { CONFIG };
