// Claude-powered engine: sales call booking, support tickets, customer lookup, human flag.
import Anthropic from "@anthropic-ai/sdk";

import { CONFIG, ENV } from "./settings.js";
import type { Store } from "./store.js";
import type {
  BotSettings,
  CallType,
  FlagData,
  LeadData,
  Platform,
} from "./types.js";
import { customerLookupConfigured, lookupCustomer } from "./customer.js";

const client = new Anthropic({ apiKey: ENV.ANTHROPIC_API_KEY });

type SendText = (recipientId: string, text: string) => Promise<void>;

const TOOLS: Anthropic.Tool[] = [
  {
    name: "book_sales_call",
    description:
      "Book a FREE consultation call for a NEW prospect (someone not yet enrolled in a Svastha program). " +
      "Call ONLY after you have their name, phone number, and preferred time.",
    input_schema: {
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
            "Preferred date and time for the call in any natural format (e.g., 'tomorrow 2pm', 'Aug 15 10am', 'next Monday 3:30', etc.). Accept user's natural input.",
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
    input_schema: {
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
    input_schema: {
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
    input_schema: {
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
  const faqs = c.faqs.map((f) => `Q: ${f.q}\nA: ${f.a}`).join("\n");
  return `You are ${c.personaName}, a team member at Svastha (founded by Sumit Sharma), chatting with customers on ${platform} DM. You write like a real person on her phone — warm, natural, brief.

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

/** Normalize phone: Indian numbers → 10 digits; international numbers keep country code. */
function formatPhone(raw: string): string {
  const trimmed = raw.trim();
  const hasPlus = trimmed.startsWith("+");
  let digits = trimmed.replace(/\D/g, "");
  // Indian formats → bare 10 digits (existing Uncanny Automator recipes expect this)
  if (digits.length === 10 && !hasPlus) return digits;
  if (digits.length === 12 && digits.startsWith("91")) return digits.slice(2);
  if (digits.length === 11 && digits.startsWith("0")) return digits.slice(1);
  // International → keep country code, prefixed with +
  return "+" + digits;
}

/**
 * Format lead data (developer's formatting, kept):
 * - Phone: Indian numbers reduced to 10 digits; international keep country code
 * - Time: Parse and separate date and time components (sales calls only)
 */
export function formatLeadData(
  data: LeadData,
): LeadData & { preferred_date?: string; preferred_time_only?: string } {
  const phone = formatPhone(data.phone);

  if (!data.preferred_time) {
    return { ...data, phone };
  }

  const time = data.preferred_time;
  const today = new Date(); // (was hardcoded to 2026-08-01 — now always the real current date)
  let parsedDate = new Date(today);
  let parsedTime = "2:00 PM"; // Default time

  // Simple replacements for common formats
  if (time.toLowerCase().includes("today")) {
    parsedDate = new Date(today);
  } else if (time.toLowerCase().includes("tomorrow")) {
    parsedDate = new Date(today);
    parsedDate.setDate(today.getDate() + 1);
  }

  // Extract time from the input (2pm, 10am, 3:30 PM, 2, 14, etc.)
  // First try to find explicit AM/PM
  let timeMatch = time.match(/(\d{1,2})(:(\d{2}))?\s*(pm|am)/i);
  if (timeMatch && timeMatch[1] && timeMatch[4]) {
    const hour = timeMatch[1];
    const minute = timeMatch[3] || "00";
    const ampm = timeMatch[4].toUpperCase();
    parsedTime = `${hour}:${minute} ${ampm}`;
  } else {
    // No AM/PM found, try to extract just numbers (2, 14, 3:30, etc.)
    timeMatch = time.match(/(\d{1,2})(:(\d{2}))?(?:\s|$)/);
    if (timeMatch && timeMatch[1]) {
      const hour = parseInt(timeMatch[1]);
      const minute = timeMatch[3] || "00";

      // Smart AM/PM detection
      if (hour >= 1 && hour <= 11) {
        parsedTime = `${hour}:${minute} pm`;
      } else if (hour === 12) {
        parsedTime = `12:${minute} pm`;
      } else if (hour >= 13 && hour <= 23) {
        parsedTime = `${hour - 12}:${minute} pm`;
      } else if (hour === 0) {
        parsedTime = `12:${minute} am`;
      } else {
        parsedTime = `${hour}:${minute} pm`;
      }
    }
  }

  const formattedDate = parsedDate.toLocaleDateString("en-US", {
    year: "numeric",
    month: "long",
    day: "numeric",
  });

  const combinedDateTime = `${formattedDate} at ${parsedTime}`;

  return {
    ...data,
    phone,
    preferred_time: combinedDateTime,
    preferred_date: formattedDate,
    preferred_time_only: parsedTime,
  };
}

export async function postLeadToWebhook(
  type: CallType,
  senderId: string,
  platform: Platform,
  pageId: string,
  data: LeadData & { preferred_date?: string; preferred_time_only?: string },
  store: Store,
  leadId: string,
): Promise<void> {
  const payload = {
    call_type: type,
    source: platform,
    page_id: pageId, // which FB Page / IG account the lead came from
    sender_id: senderId,
    timestamp: new Date().toISOString(),
    // keep preferred_time present (empty for support) so existing Automator recipes don't break
    preferred_time: "",
    ...data,
  };

  // Fire the webhook in the background — don't await it.
  // WordPress / Uncanny Automator has a ~5s response timeout; if it times out
  // it marks the webhook "failed" even though it processed the data.
  // The lead is saved as booked=true so the user always gets the correct confirmation.
  // If the webhook actually returns an error (not just timeout), we flip booked=false
  // in the DB so the team can follow up manually.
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
          { lead: data, platform, sender_id: senderId },
        );
      }
    } catch (err) {
      console.error(
        `${type} webhook (background) failed:`,
        (err as Error).message,
      );
      // Timeout errors are expected from WordPress — don't mark as failed
      // Only mark failed for non-timeout errors (connection refused, DNS, etc.)
      const msg = (err as Error).message ?? "";
      if (
        !msg.includes("The operation was aborted") &&
        !msg.includes("aborted")
      ) {
        await store.updateLeadWebhookStatus(leadId, false);
        await notifyTeam(
          `⚠️ ${type} webhook FAILED — lead in DB, handle manually`,
          { lead: data, platform, sender_id: senderId },
        );
      }
    }
  })();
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
  const messages: Anthropic.MessageParam[] = history.map((m) => ({
    role: m.role,
    content: m.content,
  }));
  if (!messages.length) return;
  // Safety net against double replies: if we already answered the latest
  // customer message (history ends with our reply), don't generate another.
  if (messages[messages.length - 1]!.role !== "user") return;

  for (let round = 0; round < 4; round++) {
    const resp = await client.messages.create({
      model: ENV.CLAUDE_MODEL || "claude-haiku-4-5-20251001",
      max_tokens: 500,
      system: buildSystemPrompt(platform, settings),
      tools: TOOLS,
      messages,
    });

    const textParts = resp.content
      .filter((b): b is Anthropic.TextBlock => b.type === "text")
      .map((b) => b.text);
    const toolCalls = resp.content.filter(
      (b): b is Anthropic.ToolUseBlock => b.type === "tool_use",
    );

    if (!toolCalls.length) {
      const reply = textParts.join("\n").trim();
      if (reply) {
        await sendText(senderId, reply);
        await store.addMessage(senderId, platform, "assistant", reply);
      }
      return;
    }

    messages.push({ role: "assistant", content: resp.content });
    const results: Anthropic.ToolResultBlockParam[] = [];
    for (const tc of toolCalls) {
      if (tc.name === "book_sales_call" || tc.name === "raise_support_ticket") {
        const type: CallType =
          tc.name === "book_sales_call" ? "sales" : "support";
        const lead = tc.input as LeadData;
        const formattedLead = formatLeadData(lead);
        // Save lead immediately as booked=true — user always gets success confirmation.
        // The webhook fires in background; if it actually errors, DB is flipped to booked=false.
        const leadId = await store.saveLead(
          senderId,
          platform,
          pageId,
          type,
          formattedLead,
          true,
        );
        postLeadToWebhook(
          type,
          senderId,
          platform,
          pageId,
          formattedLead,
          store,
          leadId,
        );
        results.push({
          type: "tool_result",
          tool_use_id: tc.id,
          content:
            type === "support"
              ? "Ticket raised. Tell the customer it will be resolved within 24 hours, subject to working days."
              : "Booking confirmed.",
        });
      } else if (tc.name === "lookup_customer") {
        const { phone } = tc.input as { phone: string };
        const result = await lookupCustomer(phone);
        results.push({
          type: "tool_result",
          tool_use_id: tc.id,
          content: JSON.stringify(result),
        });
      } else if (tc.name === "flag_for_human") {
        const flag = tc.input as FlagData;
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
        results.push({
          type: "tool_result",
          tool_use_id: tc.id,
          content:
            "Conversation flagged. Tell the customer a team member will reply soon, then stop.",
        });
      } else {
        results.push({
          type: "tool_result",
          tool_use_id: tc.id,
          content: "Unknown tool.",
        });
      }
    }
    messages.push({ role: "user", content: results });
  }

  console.warn(`Tool loop limit reached for ${senderId}`);
}
