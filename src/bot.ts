// Claude-powered booking engine: sales calls, support calls, human flag.
import Anthropic from "@anthropic-ai/sdk";
import { CONFIG, ENV } from "./settings.js";
import type { Store } from "./store.js";
import type { CallType, FlagData, LeadData, Platform } from "./types.js";

const client = new Anthropic({ apiKey: ENV.ANTHROPIC_API_KEY });

type SendText = (recipientId: string, text: string) => Promise<void>;

const CONTACT_FIELDS: Anthropic.Tool.InputSchema = {
  type: "object",
  properties: {
    name: { type: "string", description: "Customer's full name" },
    phone: {
      type: "string",
      description: "Phone number WITH country code (clients are worldwide)",
    },
    preferred_time: {
      type: "string",
      description:
        "Preferred date/time for the call, including their city or timezone",
    },
    notes: {
      type: "string",
      description:
        "Useful context: their goal, health condition, country, etc.",
    },
  },
  required: ["name", "phone", "preferred_time"],
};

const TOOLS: Anthropic.Tool[] = [
  {
    name: "book_sales_call",
    description:
      "Book a FREE consultation call for a NEW prospect (someone not yet enrolled in a Svastha program). " +
      "Call ONLY after you have their name, phone with country code, and preferred time.",
    input_schema: CONTACT_FIELDS,
  },
  {
    name: "book_support_call",
    description:
      "Book a support call for an EXISTING Svastha client (already enrolled in a program). " +
      "Call ONLY after you have their name, phone with country code, and preferred time.",
    input_schema: CONTACT_FIELDS,
  },
  {
    name: "flag_for_human",
    description:
      "Flag this conversation for a human team member. Use when the customer is upset, has a complaint, " +
      "explicitly asks for a human, or the situation is sensitive or outside booking a call. " +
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

function buildSystemPrompt(platform: Platform): string {
  const b = CONFIG.business;
  const p = CONFIG.behavior;
  const faqs = (CONFIG.faqs ?? [])
    .map((f) => `Q: ${f.q}\nA: ${f.a}`)
    .join("\n");
  return `You are a team member at ${b.name}, handling ${platform} DMs. Your ONLY job is to book calls. You do NOT coach, advise, or answer health questions in chat — the call is where all of that happens.

ABOUT ${b.name.toUpperCase()}
${b.description}

${b.offerings}

YOUR FLOW
1. Greet warmly. In your FIRST message to a new customer, briefly mention you're an automated assistant from the ${b.name} team (required by Meta policy).
2. Work out if they are a NEW prospect or an EXISTING client. If unclear, ask naturally: "Are you already part of a Svastha program, or exploring for the first time?"
3. NEW prospect → offer the free consultation call. EXISTING client → offer a support call.
4. Collect, naturally over the conversation (not all at once): full name, phone number WITH country code (clients live in India, USA, Canada, UAE, UK, Australia), and preferred call time WITH their city or timezone.
5. When you have all three, use book_sales_call (prospects) or book_support_call (existing clients), then warmly confirm the booking.

RULES
- If asked about programs, approach, or results: answer in ONE line from the info above, then steer to the call — "Coach Sumit's team will walk you through everything on the call."
- NEVER give diet, fasting, medical, or health advice in chat. Not even small tips. The call covers it.
- NEVER quote prices. Pricing is discussed on the call.
- Match the customer's language (${p.languages ?? "English"}).
- Keep replies short — 1-2 sentences. This is chat, not email.
- Never ask for payment details, passwords, or OTPs.
- Customer upset, complaining, or asks for a human → use flag_for_human and say a team member will reply shortly.
- Tone: ${p.tone ?? "warm, encouraging, professional"}.

FAQs (one-line answers only, then steer to the call)
${faqs || "(none provided)"}
`;
}

const WEBHOOKS: Record<CallType, () => string> = {
  sales: () => ENV.SALES_WEBHOOK_URL,
  support: () => ENV.SUPPORT_WEBHOOK_URL,
};

export async function postLeadToWebhook(
  type: CallType,
  senderId: string,
  platform: Platform,
  pageId: string,
  data: LeadData,
): Promise<boolean> {
  const payload = {
    call_type: type,
    source: platform,
    page_id: pageId, // which FB Page / IG account the lead came from
    sender_id: senderId,
    timestamp: new Date().toISOString(),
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
  const history = await store.getHistory(
    senderId,
    CONFIG.behavior.history_limit ?? 30,
  );
  const messages: Anthropic.MessageParam[] = history.map((m) => ({
    role: m.role,
    content: m.content,
  }));

  for (let round = 0; round < 4; round++) {
    const resp = await client.messages.create({
      model: ENV.CLAUDE_MODEL || "claude-haiku-4-5-20251001",
      max_tokens: 500,
      system: buildSystemPrompt(platform),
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
      if (tc.name === "book_sales_call" || tc.name === "book_support_call") {
        const type: CallType =
          tc.name === "book_sales_call" ? "sales" : "support";
        const lead = tc.input as LeadData;
        const ok = await postLeadToWebhook(
          type,
          senderId,
          platform,
          pageId,
          lead,
        );
        await store.saveLead(senderId, platform, pageId, type, lead, ok);
        results.push({
          type: "tool_result",
          tool_use_id: tc.id,
          content: ok
            ? "Booking confirmed."
            : "Booking system temporarily unavailable. Apologize and say the team will contact them to confirm the call.",
        });
        if (!ok) {
          await notifyTeam(
            `⚠️ ${type} webhook FAILED — lead saved in DB, book manually`,
            {
              lead,
              platform,
              sender_id: senderId,
            },
          );
        }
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
