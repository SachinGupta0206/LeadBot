# Update — v4 (OpenAI switch, comment automation, full control panel)

Build passes (`npm run build`), all features unit-tested. Nothing breaks on
deploy: comment automation ships OFF, Claude stays the default AI.

## New files
- `src/ai.ts` — provider-neutral AI layer (Claude + OpenAI, same tool loop) + live model lists
- `src/meta.ts` — Graph API helpers (DMs, comment reply, private reply, delete) — moved out of server.ts
- `src/comments.ts` — comment engine: keyword→DM rules + AI moderation
- `src/admin.ts` — multi-page control panel (all admin routes moved here)

## 1. OpenAI switch (panel → AI Settings)
- `settings.ai_provider` / `settings.ai_model`, editable in the panel; model
  dropdown is fetched live from the provider (`/admin/api/models`).
- OpenAI needs `OPENAI_API_KEY` env var (optional). Claude remains default.
- Both DMs and comment AI use the selected engine. No redeploy to switch.

## 2. Comment automation (panel → Comments + Automations)
- **Keyword → DM** (Automations page): `keyword | DM message | optional public reply`,
  whole-word, case-insensitive. DM goes via Meta private replies (recipient.comment_id).
- **AI moderation** (Comments page): owner-trained rules in plain language; AI can
  reply_public / send_private_dm / delete_comment / ignore, multiple actions per
  comment (e.g. negative comment → DM + delete). Deleting has its own opt-in toggle
  and is blocked at code level when off. Every action logged (Comments page).
- **Meta app setup required (developer):**
  - Webhook fields: `feed` (Facebook Page), `comments` (Instagram)
  - Permissions: `pages_manage_engagement`, `pages_read_user_content` (FB);
    `instagram_business_manage_comments` (IG)
  - Public (non-tester) use requires adding these to App Review.

## 3. Control panel (`/admin?key=...`)
Tabs: Dashboard (stats, bookings, flags) · Conversations (browse chats, read
transcripts, reset users) · Comments (settings + activity log) · Automations
(keyword rules) · AI Settings (provider/model) · Knowledge (persona, business
info, FAQs, rules). Old endpoints kept working; reset-user now also a form.

## 4. Time format in webhooks
`preferred_time_only` is always clean 12-hour text like `2:00 PM` (uppercase,
space before AM/PM) in every parsing branch; `preferred_time` = "August 5, 2026
at 2:00 PM"; `preferred_date` unchanged. 24h inputs (14:00) convert correctly.

## Deploy
1. `npm run build` → deploy.
2. Optional env: `OPENAI_API_KEY` (only to enable the OpenAI option).
3. Meta app: add the comment webhook fields + permissions above, then enable
   comment automation in the panel when ready to test (testers only until the
   App Review addition is approved).
