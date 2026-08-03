# Update — v3 (Priya, support tickets, customer lookup, admin settings)

For the developer. All existing behavior (PAGE_TOKENS routing, IG changes[]
handling, IG echo skip, /{accountId}/messages send path, phone/date formatting,
reset-user tooling) is preserved. `npm run build` passes; unit-tested.

## What changed

**1. Persona + prompt (src/bot.ts)**
The bot is now "Priya" — short, human-style replies. Language mirroring is
explicit: replies follow the language of the customer's most recent message
(fixes the Hinglish-switch bug, which was caused by the old prompt's static
"match the customer's language" line). Honest if directly asked whether it's a bot.

**2. Support flow**
`book_support_call` → `raise_support_ticket(name, phone, issue)`. No callback
time is asked; the bot tells the customer resolution within 24h on working days.
The support webhook payload keeps `preferred_time: ""` so existing Automator
recipes that map that field don't break; new field: `issue`.

**3. Phone handling (src/bot.ts formatPhone)**
Indian numbers still normalize to bare 10 digits (unchanged for your recipes).
NEW: international numbers now keep their country code as `+<digits>` instead of
being truncated to the last 10 digits. The bot asks for a country code when the
customer is outside India. Also fixed: date parsing used a hardcoded
`new Date("2026-08-01")` as "today" — now uses the real current date.

**4. Double replies fixed (src/server.ts)**
- Debounce: all messages from a sender within 4s → ONE reply from full history.
- Per-sender lock: no parallel generations; a message arriving mid-generation
  triggers one follow-up pass instead of a second parallel reply.
- `message_edit(num_edit=0)` events no longer synthesize a fake
  "[customer sent a attachment]" message (that was one duplicate source) — they
  only schedule a debounced reply, which is a no-op if already answered.
- Safety net in bot.ts: if history already ends with our reply, skip generation.

**5. Customer lookup (src/customer.ts — NEW)**
`lookup_customer` tool: existing customers give their registered mobile number
and Priya can greet them by name and answer plan/expiry questions. Requires the
Svastha app backend to expose (adapt names in customer.ts if different):

```
GET {CUSTOMER_API_URL}?phone=<digits with country code, 10-digit = +91 assumed>
Authorization: Bearer {CUSTOMER_API_KEY}
200 → {"found":true,"name":"...","active_plan":"...","plan_expiry":"YYYY-MM-DD", ...}
200 → {"found":false}
```

Extra fields returned are passed to the AI as-is. Until `CUSTOMER_API_URL` is
set in env, the tool reports "not configured" and the bot works as before.

**6. Owner admin panel (src/server.ts + store.ts settings collection)**
`/admin?key=...` now has a "Bot knowledge & rules" form: assistant name, intro
line, tone, languages, business description, offerings, FAQs (Question | Answer
per line), and free-form extra rules. Saved to Mongo `settings` collection,
picked up immediately (60s cache, invalidated on save). Empty fields fall back
to config.yaml. Owner edits this without deploys.

## Deploy checklist
1. `npm run build` → deploy as usual.
2. Add env vars (both optional): `CUSTOMER_API_URL`, `CUSTOMER_API_KEY`.
3. After deploy, open `/admin?key=...` → fill the knowledge form once.
4. Test: double-text the bot rapidly (expect ONE reply), switch to Hinglish
   mid-chat (expect Hinglish back), support flow (no callback time asked),
   foreign number (expect country-code question).
