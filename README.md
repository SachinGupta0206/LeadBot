# Svastha Chat Lead Bot

24/7 Facebook + Instagram DM booking assistant for Svastha (svastha.fit).
Powered by Claude. Books sales calls (new prospects) and support calls (existing
clients) via Uncanny Automator webhooks, flags tricky conversations for humans,
and auto-pauses when a team member replies from the Business Suite inbox.

**Deployment: see [DEPLOY.md](DEPLOY.md)** — step-by-step Railway + MongoDB guide.

## Stack
Node 18+ · TypeScript · Express · MongoDB · @anthropic-ai/sdk · Meta Messenger/Instagram APIs

## Files
- `src/server.ts` — webhook receiver, Meta Send API, status + /admin pages
- `src/bot.ts` — Claude conversation engine, 3 tools (sales call, support call, human flag)
- `src/store.ts` — MongoDB storage (history, dedup, pause state, leads, flags)
- `config.yaml` — Svastha business profile + FAQs (edit freely; the bot only knows what's here)
- `src/settings.ts` — env + config loading · `src/types.ts` — shared types
- `DEPLOY.md` — go-live guide

## Behavior summary
- Booking-only: no health/diet advice, no prices in chat — one-line answers, then steer to a call
- New prospect → SALES_WEBHOOK_URL · Existing client → SUPPORT_WEBHOOK_URL · Human needed → NOTIFY_WEBHOOK_URL
- First message discloses it's an automated assistant (Meta policy)
- Replies only within Meta's 24h messaging window (compliant by design)
- Human agent replies from inbox → bot silent for that user for 12h

## Local development
Copy `.env.example` → `.env`, fill it in (needs a MongoDB URI — Atlas free tier works),
then `npm install && npm run dev` (hot TS via tsx). Health check at `http://localhost:8000/health`.

## Lead dashboard
`https://<your-domain>/admin?key=<ADMIN_KEY>` — recent bookings, human flags, webhook status.
