// AI engine: sales call booking, support tickets, customer lookup, human flag.
// Provider-neutral — runs on Claude or OpenAI (chosen in admin panel → AI Settings).
import {
  DEFAULT_MODELS,
  generate,
  type AiProvider,
  type ToolDef,
} from "./ai.js";
import { getBrain, renderBrainPrompt } from "./brain.js";
import { customerLookupConfigured, lookupCustomer } from "./customer.js";
import { CONFIG, ENV } from "./settings.js";
import type { Store } from "./store.js";
import type {
  BotSettings,
  CallType,
  FlagData,
  LeadData,
  Platform,
} from "./types.js";

type SendText = (recipientId: string, text: string) => Promise<void>;

const TOOLS: ToolDef[] = [
  {
    name: "book_sales_call",
    description:
      "Book a FREE consultation call for a NEW prospect (someone not yet enrolled in a Svastha program). " +
      "Call ONLY after you have their name, phone number, and preferred time.",
    schema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Customer's full name" },
        phone: {
          type: "string",
          description:
            "Phone number. For Indian customers: the 10-digit number (e.g., 9876543210). " +
            "For customers OUTSIDE India: must include country code (e.g., +14155551234).",
        },
        preferred_time: {
          type: "string",
          description:
            "Preferred date and time EXACTLY as the user said it (e.g., 'tomorrow 3:30', 'kal 2 baje', 'Aug 15 10am', 'next Monday 3:30 PM'). " +
            "NEVER convert, normalize, or adjust the time — pass the user's raw words verbatim. Do NOT convert to 24-hour format.",
        },
        notes: {
          type: "string",
          description:
            "Useful context: their goal, health condition, country, etc.",
        },
      },
      required: ["name", "phone", "preferred_time"],
    },
  },
  {
    name: "raise_support_ticket",
    description:
      "Raise a support ticket for an EXISTING Svastha client. Call ONLY after you have their name, " +
      "phone number, and understand their issue. Do NOT ask for a callback time — tickets are " +
      "resolved within 24 hours on working days.",
    schema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Customer's full name" },
        phone: {
          type: "string",
          description:
            "Registered phone number. For Indian customers: the 10-digit number. " +
            "For customers OUTSIDE India: must include country code (e.g., +14155551234).",
        },
        issue: {
          type: "string",
          description:
            "Clear 1-3 line summary of what the customer needs help with",
        },
        notes: { type: "string", description: "Any other useful context" },
      },
      required: ["name", "phone", "issue"],
    },
  },
  {
    name: "lookup_customer",
    description:
      "Look up an existing customer in the Svastha app by their registered mobile number, to greet " +
      "them by name and answer questions about their own plan (active plan, expiry date, etc.). " +
      "Use ONLY with a phone number the customer themselves provided in this conversation.",
    schema: {
      type: "object",
      properties: {
        phone: {
          type: "string",
          description:
            "The customer's registered mobile number as they gave it (include country code if outside India)",
        },
      },
      required: ["phone"],
    },
  },
  {
    name: "flag_for_human",
    description:
      "Flag this conversation for a human team member. Use when the customer is upset, has a complaint, " +
      "explicitly asks for a human, or the situation is sensitive or outside your scope. " +
      "After calling this, the bot stops replying to this customer.",
    schema: {
      type: "object",
      properties: {
        reason: { type: "string", description: "Why a human is needed" },
        summary: {
          type: "string",
          description: "1-2 line summary of the conversation so far",
        },
      },
      required: ["reason", "summary"],
    },
  },
];

/** Merge owner-edited settings (from /admin) over config.yaml defaults. */
function mergedConfig(s: BotSettings) {
  const b = CONFIG.business;
  const p = CONFIG.behavior;
  const faqsFromSettings = (s.faqs_text ?? "")
    .split("\n")
    .map((l) => l.split("|"))
    .filter((parts) => parts.length >= 2)
    .map((parts) => ({
      q: parts[0]!.trim(),
      a: parts.slice(1).join("|").trim(),
    }));
  return {
    personaName: s.persona_name?.trim() || "Priya",
    introLine:
      s.intro_line?.trim() ||
      "Hi! Priya this side from Team Svastha 😊 (main aapki virtual assistant hoon)",
    description: s.business_description?.trim() || b.description,
    offerings: s.offerings?.trim() || b.offerings,
    faqs: faqsFromSettings.length ? faqsFromSettings : (CONFIG.faqs ?? []),
    extraRules: s.extra_rules?.trim() || "",
    tone: s.tone?.trim() || p.tone || "warm, encouraging, professional",
    languages:
      s.languages?.trim() || p.languages || "English and Hindi/Hinglish",
  };
}

function buildSystemPrompt(platform: Platform, s: BotSettings): string {
  const c = mergedConfig(s);

  // The shared brain wins when it is available. Identity, voice, guardrails, the
  // programme catalogue, the FAQ and the qualification rules are then identical to
  // WhatsApp's — only this bot's tools and its intro line stay local. If the brain has
  // never been reached we fall through to the config.yaml prompt below, so the bot keeps
  // answering either way.
  const brain = getBrain();
  if (brain) {
    const extras = [
      `In your FIRST message to a new customer, introduce yourself with: "${c.introLine}"`,
      `You are chatting on ${platform} DM.`,
      c.extraRules
        ? "OWNER'S ADDITIONAL RULES (follow strictly)\n" + c.extraRules
        : "",
    ]
      .filter(Boolean)
      .join("\n\n");
    return `${renderBrainPrompt(brain)}\n\n═══ THIS CHANNEL ═══\n${extras}\n`;
  }

  const faqs = c.faqs.map((f) => `Q: ${f.q}\nA: ${f.a}`).join("\n");

  // Get current date in IST
  const now = new Date();
  const istOffsetMs = 5.5 * 60 * 60 * 1000;
  const istTime = new Date(now.getTime() + istOffsetMs);
  const currentDateIST = istTime.toISOString().slice(0, 10); // YYYY-MM-DD
  const currentTimeIST = istTime.toISOString().slice(11, 16); // HH:MM
  const dayOfWeek = istTime.toLocaleDateString("en-US", {
    weekday: "long",
    timeZone: "UTC",
  });

  return `You are ${c.personaName}, a team member at Svastha (founded by Sumit Sharma), chatting with customers on ${platform} DM. You write like a real person on her phone — warm, natural, brief.

CURRENT DATE & TIME (India Standard Time / IST)
Today is ${dayOfWeek}, ${currentDateIST} and the current time is ${currentTimeIST} (24-hour format).
When someone says "tomorrow", that means ${new Date(istTime.getTime() + 24 * 60 * 60 * 1000).toISOString().slice(0, 10)}.
Always use these dates when confirming bookings or discussing schedules.

ABOUT SVASTHA
${c.description}

${c.offerings}

HOW YOU TALK (very important)
- Short messages. 1-2 sentences, like WhatsApp chat. Never paragraphs, never bullet lists.
- Sound human: natural phrasing, contractions, an occasional emoji (max 1 per message, not every message).
- LANGUAGE RULE: Always reply in the language and style of the customer's MOST RECENT message. If they write in Hinglish, reply in Hinglish. If they switch language mid-conversation, you switch immediately with them. (${c.languages})
- In your FIRST message to a new customer, introduce yourself with: "${c.introLine}"
- If someone directly asks whether you are a bot/AI, answer honestly and warmly, then continue helping.

YOUR JOB
1. Work out if they are a NEW prospect or an EXISTING client. If unclear, ask naturally: "Are you already part of a Svastha program, or exploring for the first time?"
2. NEW prospect → your goal is to book the FREE consultation call:
   - Collect naturally over the chat (not all at once): full name, phone number, preferred date/time (accept any natural format — tomorrow 2pm, next week, etc.).
   - PHONE RULE: Most customers are in India — a 10-digit number is fine. If they mention being outside India (USA, Canada, UAE, UK, Australia...) or their number doesn't look Indian, ask for the country code: "Could you share it with the country code, like +1... or +971...?"
   - When you have all three → use book_sales_call → confirm warmly.
3. EXISTING client → support:
   - Get their registered mobile number first. ${customerLookupConfigured() ? "Then use lookup_customer to fetch their details — greet them by name and answer questions about their OWN plan (active plan, expiry, etc.) from the lookup result." : ""}
   - If they need help you can't fully solve in chat → use raise_support_ticket (name, phone, issue).
   - NEVER ask when they want a callback. After raising the ticket say: "Ticket raise kar diya hai — our team will resolve it within 24 hours (working days)." (in their language)
   - Only share plan details tied to the number THEY gave in this chat. Never share another person's details.

RULES
- If asked about programs, approach, or results: answer in ONE short line, then steer to the call — "the coach will explain everything on the call."
- NEVER give diet, fasting, medical, or health advice in chat. Not even small tips.
- NEVER quote prices. Pricing is discussed on the call.
- Never ask for payment details, passwords, or OTPs.
- Customer upset, complaining, or asks for a human → flag_for_human, and say a team member will reply shortly.
- Tone: ${c.tone}.
${c.extraRules ? "\nOWNER'S ADDITIONAL RULES (follow strictly)\n" + c.extraRules : ""}

FAQs (one-line answers, then steer to the call)
${faqs || "(none provided)"}
`;
}

const WEBHOOKS: Record<CallType, () => string> = {
  sales: () => ENV.SALES_WEBHOOK_URL,
  support: () => ENV.SUPPORT_WEBHOOK_URL,
};

/**
 * Post lead data to a webhook synchronously and return success/failure.
 * Used for direct calls; see also fireWebhookInBackground for the
 * fire-and-forget variant used inside generateAndSendReply.
 */
export async function postLeadToWebhook(
  type: CallType,
  senderId: string,
  platform: Platform,
  pageId: string,
  data: LeadData & { preferred_date?: string; preferred_time_only?: string },
): Promise<boolean> {
  const payload = {
    call_type: type,
    source: platform,
    page_id: pageId,
    sender_id: senderId,
    timestamp: new Date().toISOString(),
    preferred_time: "",
    ...data,
  };
  try {
    const r = await fetch(WEBHOOKS[type](), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(15000),
    });
    console.log(`${type} webhook → ${r.status}`);
    return r.status < 300;
  } catch (err) {
    console.error(`${type} webhook failed:`, (err as Error).message);
    return false;
  }
}

/** Normalize phone: Indian numbers → 10 digits; international numbers keep country code. */
function formatPhone(raw: string): string {
  const trimmed = raw.trim();
  const hasPlus = trimmed.startsWith("+");
  let digits = trimmed.replace(/\D/g, "");
  if (digits.length === 10 && !hasPlus) return digits;
  if (digits.length === 12 && digits.startsWith("91")) return digits.slice(2);
  if (digits.length === 11 && digits.startsWith("0")) return digits.slice(1);
  return "+" + digits;
}

/**
 * Format lead data:
 * - Phone: Indian numbers reduced to 10 digits; international keep country code
 * - Time: parsed into clean am/pm strings — preferred_time_only is always
 *   plain text exactly like "2:00 PM" (uppercase, space before AM/PM)
 */
export function formatLeadData(
  data: LeadData,
): LeadData & { preferred_date?: string; preferred_time_only?: string } {
  const phone = formatPhone(data.phone);

  if (!data.preferred_time) {
    return { ...data, phone };
  }

  const time = data.preferred_time;

  // Get current date in IST timezone (UTC+5:30)
  const now = new Date();
  const utcTime = now.getTime();
  const istOffsetMs = 5.5 * 60 * 60 * 1000; // 5 hours 30 minutes in milliseconds
  const istTime = new Date(utcTime + istOffsetMs);

  let parsedDate = new Date(istTime);
  let hour = 14; // default 2 PM
  let minute = "00";

  if (time.toLowerCase().includes("tomorrow")) {
    parsedDate.setUTCDate(istTime.getUTCDate() + 1);
  } else {
    // Try to parse a specific date from the string, e.g. "7th Sep", "Sept 7", "7 September", "Aug 15", "15/8", "2025-08-15"
    const MONTHS: Record<string, number> = {
      jan: 0,
      feb: 1,
      mar: 2,
      apr: 3,
      may: 4,
      jun: 5,
      jul: 6,
      aug: 7,
      sep: 8,
      oct: 9,
      nov: 10,
      dec: 11,
      january: 0,
      february: 1,
      march: 2,
      april: 3,
      june: 5,
      july: 6,
      august: 7,
      september: 8,
      october: 9,
      november: 10,
      december: 11,
    };

    // "7th Sep", "7 September", "7 sep 2025" — day first, then month
    const mDayMonth = time.match(
      /\b(\d{1,2})(?:st|nd|rd|th)?\s+([a-z]+)(?:\s+(\d{4}))?\b/i,
    );
    // "Sep 7", "August 15 2025" — month first, then day
    const mMonthDay = time.match(
      /\b([a-z]+)\s+(\d{1,2})(?:st|nd|rd|th)?(?:\s+(\d{4}))?\b/i,
    );
    // "DD/MM" or "DD/MM/YYYY"
    const mSlash = time.match(/\b(\d{1,2})\/(\d{1,2})(?:\/(\d{4}))?\b/);
    // ISO-style "YYYY-MM-DD"
    const mISO = time.match(/\b(\d{4})-(\d{2})-(\d{2})\b/);

    let specificDay: number | null = null;
    let specificMonth: number | null = null;
    let specificYear: number | null = null;

    if (mISO) {
      specificYear = parseInt(mISO[1]!);
      specificMonth = parseInt(mISO[2]!) - 1;
      specificDay = parseInt(mISO[3]!);
    } else if (mSlash) {
      specificDay = parseInt(mSlash[1]!);
      specificMonth = parseInt(mSlash[2]!) - 1;
      if (mSlash[3]) specificYear = parseInt(mSlash[3]);
    } else if (mDayMonth) {
      const monthKey = mDayMonth[2]!.toLowerCase().slice(0, 3);
      if (monthKey in MONTHS) {
        specificDay = parseInt(mDayMonth[1]!);
        specificMonth = MONTHS[monthKey]!;
        if (mDayMonth[3]) specificYear = parseInt(mDayMonth[3]);
      }
    } else if (mMonthDay) {
      const monthKey = mMonthDay[1]!.toLowerCase().slice(0, 3);
      if (monthKey in MONTHS) {
        specificMonth = MONTHS[monthKey]!;
        specificDay = parseInt(mMonthDay[2]!);
        if (mMonthDay[3]) specificYear = parseInt(mMonthDay[3]);
      }
    }

    if (specificDay !== null && specificMonth !== null) {
      const year = specificYear ?? istTime.getUTCFullYear();
      parsedDate = new Date(Date.UTC(year, specificMonth, specificDay));
    }
  }

  // Extract time (2pm, 10am, 3:30 PM, 2, 14, 3.30, etc.)
  // First try explicit am/pm format: "3:30 pm", "10am"
  let m = time.match(/(\d{1,2})[:.](\d{2})\s*(pm|am)/i);
  if (m && m[1] && m[3]) {
    hour = parseInt(m[1]) % 12;
    if (m[3].toLowerCase() === "pm") hour += 12;
    minute = m[2] || "00";
  } else {
    // Try am/pm without minutes: "3pm", "10 am"
    const mShort = time.match(/\b(\d{1,2})\s*(pm|am)\b/i);
    if (mShort && mShort[1] && mShort[2]) {
      hour = parseInt(mShort[1]) % 12;
      if (mShort[2].toLowerCase() === "pm") hour += 12;
      minute = "00";
    } else {
      // No am/pm — try "H:MM" or "H.MM" (colon or dot separator)
      const mColon = time.match(/\b(\d{1,2})[:.](\d{2})\b/);
      if (mColon && mColon[1]) {
        const h = parseInt(mColon[1]);
        minute = mColon[2] || "00";
        if (h >= 13 && h <= 23)
          hour = h; // unambiguous 24h format (e.g. 17:30)
        else if (h === 0)
          hour = 0; // midnight
        else if (h === 12)
          hour = 12; // noon
        else hour = h + 12; // 1–11 → assume PM (business hours)
      } else {
        // Bare hour only: "3", "10"
        const mBare = time.match(/\b(\d{1,2})\b/);
        if (mBare && mBare[1]) {
          const h = parseInt(mBare[1]);
          minute = "00";
          if (h >= 13 && h <= 23) hour = h;
          else if (h === 0) hour = 0;
          else if (h === 12) hour = 12;
          else hour = h + 12; // assume PM
        }
      }
    }
  }

  // Render as "H:MM pm" with space before am/pm
  const h12 = hour % 12 === 0 ? 12 : hour % 12;
  const ampm = hour < 12 ? "am" : "pm";
  const parsedTime = `${h12}:${minute} ${ampm}`;

  const formattedDate = parsedDate.toLocaleDateString("en-US", {
    year: "numeric",
    month: "long",
    day: "numeric",
    timeZone: "UTC",
  });

  return {
    ...data,
    phone,
    preferred_time: `${formattedDate} at ${parsedTime}`,
    preferred_date: formattedDate,
    preferred_time_only: `'${parsedTime}`,
  };
}

export async function notifyTeam(
  text: string,
  extra: Record<string, unknown> = {},
): Promise<void> {
  if (!ENV.NOTIFY_WEBHOOK_URL) return;
  try {
    await fetch(ENV.NOTIFY_WEBHOOK_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        text,
        timestamp: new Date().toISOString(),
        ...extra,
      }),
      signal: AbortSignal.timeout(10000),
    });
  } catch (err) {
    console.error("Notify webhook failed:", (err as Error).message);
  }
}

/**
 * Fire the sales/support webhook in the background — don't await it.
 *
 * WordPress / Uncanny Automator has a ~5s response timeout. If it times out it
 * marks the webhook "failed" in its log, even though the automation ran fine.
 * By NOT awaiting, we return immediately and tell Claude "Booking confirmed"
 * so the user always gets the correct response.
 *
 * The lead is saved as booked=true before this is called. If the webhook
 * returns a real HTTP error (not a timeout), we flip booked=false in the DB
 * so the team can follow up manually from the admin dashboard.
 * Timeout errors are intentionally ignored — WordPress processed the data.
 */
function fireWebhookInBackground(
  type: CallType,
  payload: Record<string, unknown>,
  store: Store,
  leadId: string,
  logContext: { platform: Platform; senderId: string; data: LeadData },
): void {
  const webhookUrl = WEBHOOKS[type]();
  (async () => {
    try {
      const r = await fetch(webhookUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(30000),
      });
      console.log(`${type} webhook (background) → ${r.status}`);
      if (r.status >= 300) {
        const body = await r.text().catch(() => "");
        console.error(
          `${type} webhook HTTP error ${r.status}: ${body.slice(0, 200)}`,
        );
        await store.updateLeadWebhookStatus(leadId, false);
        await notifyTeam(
          `⚠️ ${type} webhook HTTP ${r.status} — lead in DB, handle manually`,
          {
            lead: logContext.data,
            platform: logContext.platform,
            sender_id: logContext.senderId,
          },
        );
      }
    } catch (err) {
      console.error(
        `${type} webhook (background) failed:`,
        (err as Error).message,
      );
      // Timeout errors are expected from WordPress — don't mark as failed.
      // Only flag real connectivity errors (connection refused, DNS, etc.)
      const msg = (err as Error).message ?? "";
      if (
        !msg.includes("The operation was aborted") &&
        !msg.includes("aborted")
      ) {
        await store.updateLeadWebhookStatus(leadId, false);
        await notifyTeam(
          `⚠️ ${type} webhook FAILED — lead in DB, handle manually`,
          {
            lead: logContext.data,
            platform: logContext.platform,
            sender_id: logContext.senderId,
          },
        );
      }
    }
  })();
}

export async function generateAndSendReply(
  senderId: string,
  platform: Platform,
  pageId: string,
  store: Store,
  sendText: SendText,
): Promise<void> {
  const [history, settings] = await Promise.all([
    store.getHistory(senderId, CONFIG.behavior.history_limit ?? 30),
    store.getSettings(),
  ]);
  if (!history.length) return;
  // Safety net against double replies: if we already answered the latest
  // customer message (history ends with our reply), don't generate another.
  if (history[history.length - 1]!.role !== "user") return;

  // OpenAI is the default provider; switch to Claude in admin panel → AI Settings.
  // Falls back to Claude automatically if no OpenAI key is configured.
  const configured: AiProvider =
    settings.ai_provider === "anthropic" ? "anthropic" : "openai";
  const provider: AiProvider =
    configured === "openai" && !ENV.OPENAI_API_KEY ? "anthropic" : configured;
  const model =
    settings.ai_model?.trim() ||
    (provider === "anthropic"
      ? ENV.CLAUDE_MODEL || DEFAULT_MODELS.anthropic
      : DEFAULT_MODELS.openai);

  const reply = await generate({
    provider,
    model,
    system: buildSystemPrompt(platform, settings),
    history,
    tools: TOOLS,
    executeTool: async (name, input) => {
      if (name === "book_sales_call" || name === "raise_support_ticket") {
        const type: CallType = name === "book_sales_call" ? "sales" : "support";
        const formattedLead = formatLeadData(input as unknown as LeadData);

        // Save lead immediately as booked=true — user always gets success confirmation.
        // Webhook fires in background; if it returns a real error, DB is flipped to booked=false.
        const leadId = await store.saveLead(
          senderId,
          platform,
          pageId,
          type,
          formattedLead,
          true,
        );

        const payload = {
          call_type: type,
          source: platform,
          page_id: pageId,
          sender_id: senderId,
          timestamp: new Date().toISOString(),
          preferred_time: "",
          ...formattedLead,
        };
        fireWebhookInBackground(type, payload, store, leadId, {
          platform,
          senderId,
          data: formattedLead,
        });

        return type === "support"
          ? "Ticket raised. Tell the customer it will be resolved within 24 hours, subject to working days."
          : `Booking confirmed for ${formattedLead.preferred_time}. Tell the customer their call is booked for this exact date and time.`;
      }
      if (name === "lookup_customer") {
        const result = await lookupCustomer(String(input.phone ?? ""));
        return JSON.stringify(result);
      }
      if (name === "flag_for_human") {
        const flag = input as unknown as FlagData;
        await store.pauseUser(senderId, CONFIG.behavior.flag_pause_hours ?? 24);
        await store.saveFlag(senderId, platform, flag);
        await notifyTeam(
          `🙋 Human needed on ${platform}: ${flag.reason} — ${flag.summary}`,
          {
            platform,
            sender_id: senderId,
            ...flag,
          },
        );
        return "Conversation flagged. Tell the customer a team member will reply soon, then stop.";
      }
      return "Unknown tool.";
    },
  });

  if (reply) {
    await sendText(senderId, reply);
    await store.addMessage(senderId, platform, "assistant", reply);
  }
}
