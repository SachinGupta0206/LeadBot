# Go-Live Guide — Railway + MongoDB (target: 1 hour)

For the developer. Prerequisites: this code in a GitHub repo (private is fine), a Railway
account (railway.com), the Meta app already created (done — "Chat Lead Bt"), and access to
the Meta Page + IG account. Have ready: Anthropic API key, Meta Page access token, Meta App Secret.

There is **no frontend to build** — this is a headless webhook service. Customers interact
with it inside Instagram/Facebook DMs; the team monitors leads at `/admin` (built in) and in
the Meta Business Suite inbox.

## Minutes 0–10 — Railway project + MongoDB

1. Push this folder to a GitHub repo. Ensure `.env` is NOT committed (add to `.gitignore`) —
   but `config.yaml` SHOULD be committed (it's the bot's business knowledge, no secrets).
2. Railway → **New Project** → **Deploy from GitHub repo** → pick the repo.
   Railway auto-detects Node, runs `npm run build` (TypeScript compile), then `npm start`. First deploy will crash — expected, no
   variables yet.
3. In the same project: **+ New** → **Database** → **MongoDB**. Wait until it's running.
4. Open the MongoDB service → **Variables** tab → copy `MONGO_URL`.
   (Or use a MongoDB Atlas connection string if you prefer Atlas.)

## Minutes 10–20 — Variables + domain

5. Open the app service → **Variables** → add:

   | Variable | Value |
   |---|---|
   | `VERIFY_TOKEN` | any random string, e.g. `svastha-verify-x7k92mq4` |
   | `PAGE_ACCESS_TOKEN` | from Meta app (Messenger use case → access tokens) |
   | `APP_SECRET` | Meta app → App settings → Basic |
   | `ANTHROPIC_API_KEY` | from console.anthropic.com |
   | `MONGODB_URI` | the `MONGO_URL` copied in step 4 (tip: use a reference — `${{MongoDB.MONGO_URL}}`) |
   | `SALES_WEBHOOK_URL` | `https://campaigns.svastha.fit/wp-json/uap/v2/uap-450-451` |
   | `SUPPORT_WEBHOOK_URL` | `https://campaigns.svastha.fit/wp-json/uap/v2/uap-452-453` |
   | `NOTIFY_WEBHOOK_URL` | `https://campaigns.svastha.fit/wp-json/uap/v2/uap-454-455` |
   | `ADMIN_KEY` | any strong random string (protects the lead dashboard) |

   Do NOT set `PORT` — Railway injects it.
6. App service → **Settings** → **Networking** → **Generate Domain**.
   Note the URL, e.g. `https://svastha-bot.up.railway.app`.
7. Redeploy if it didn't restart automatically. Check logs for:
   `MongoDB connected` and `Chat Lead Bot listening`.
   Open `https://<domain>/` → should show "Svastha Chat Bot is running".

## Minutes 20–35 — Point Meta at Railway

8. developers.facebook.com → the app → Messenger use case → **Configure webhooks**:
   - Callback URL: `https://<railway-domain>/webhook`
   - Verify token: same `VERIFY_TOKEN` value as in Railway
   - Click **Verify and save** (app must be running — it is).
   - Subscribe to fields: `messages`, `message_echoes`.
9. Repeat the webhook setup in the **Instagram** use case section, same URL and token,
   subscribe `messages` (and `message_echoes` if offered).
10. Confirm the Page access token in Railway is for the correct Page, and the IG account
    is connected in the Instagram use case.

## Minutes 35–50 — End-to-end test

11. Make sure your personal FB/IG accounts are added as **Testers** (Meta app → App roles)
    — in dev mode only testers can trigger the bot.
12. From a tester account, DM the Facebook Page: "hi, I want to lose weight".
    Expect: bot introduces itself as Svastha's automated assistant, offers the free call.
13. Continue: give a name, phone with country code, and a time. Expect: bot books, and the
    **sales webhook** (uap-450-451) receives the payload — verify in Uncanny Automator logs.
14. Repeat on Instagram DM. Say "I'm already a Svastha member, need help" → verify the
    **support webhook** (uap-452-453) fires instead.
15. Say "I want to talk to a human" → verify the **notify webhook** (uap-454-455) fires and
    the bot goes silent for that user.
16. Reply to a test chat manually from Business Suite inbox → bot must stay silent for that
    user for 12h (human takeover).
17. Check `https://<domain>/admin?key=<ADMIN_KEY>` — bookings and flags should be listed.

## Minutes 50–60 — Open to the public

18. Meta app → App Review: request **Advanced Access** for `pages_messaging` and
    `instagram_manage_messages`. Attach a short screen recording of the test above.
    Complete Business Verification if prompted.
19. Until approval (typically days, up to ~2 weeks), the bot works only for testers.
    Plan the team workflow: humans watch the inbox; whatever the bot books appears in
    Uncanny Automator + `/admin`.

## Webhook payloads (already wired)

Sales + support bookings POST JSON:

```json
{
  "call_type": "sales",            // or "support"
  "source": "instagram",           // or "facebook"
  "sender_id": "178...",
  "timestamp": "2026-07-24T10:30:00Z",
  "name": "Priya Sharma",
  "phone": "+1 415 xxx xxxx",
  "preferred_time": "Saturday 9am PST",
  "notes": "PCOS, tried keto before, lives in SF"
}
```

Human-needed notifications POST JSON:

```json
{ "text": "🙋 Human needed on instagram: ...", "timestamp": "...", "platform": "...", "sender_id": "...", "reason": "...", "summary": "..." }
```

If Uncanny Automator expects different field names, adjust in `src/bot.ts` (`postLeadToWebhook`).

## Troubleshooting

- **Webhook verify fails**: VERIFY_TOKEN mismatch, or app crashed (check Railway logs).
- **Bot doesn't reply**: sender not a tester (dev mode), user is paused (human replied
  within 12h), or Send API error in logs (token/permissions).
- **Replies on FB but not IG**: IG use case webhook not subscribed, or IG account not
  properly linked to the Page.
- **Webhook 4xx from campaigns.svastha.fit**: endpoint expects different fields — check
  Uncanny Automator webhook trigger settings; leads are still saved in Mongo + `/admin`.
