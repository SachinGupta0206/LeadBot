// Provider-neutral AI layer: one tool-calling loop that works with both
// Anthropic (Claude) and OpenAI. The active provider + model are chosen in
// the admin panel (settings.ai_provider / settings.ai_model).
import Anthropic from "@anthropic-ai/sdk";
import { ENV } from "./settings.js";
import type { ChatMessage } from "./types.js";

export type AiProvider = "anthropic" | "openai";

export interface ToolDef {
  name: string;
  description: string;
  schema: Record<string, unknown>; // JSON schema for input
}

/** Executes a tool; returns the result text fed back to the model. */
export type ToolExecutor = (
  name: string,
  input: Record<string, unknown>,
) => Promise<string>;

export interface GenerateArgs {
  provider: AiProvider;
  model: string;
  system: string;
  history: ChatMessage[]; // alternating user/assistant, first is user
  tools: ToolDef[];
  executeTool: ToolExecutor;
  maxTokens?: number;
  maxRounds?: number;
}

export const DEFAULT_MODELS: Record<AiProvider, string> = {
  anthropic: "claude-haiku-4-5-20251001",
  openai: "gpt-4o-mini",
};

const anthropicClient = new Anthropic({ apiKey: ENV.ANTHROPIC_API_KEY });

/** Runs the conversation until the model produces a final text reply (or null). */
export async function generate(args: GenerateArgs): Promise<string | null> {
  if (args.provider === "openai") return generateOpenAI(args);
  return generateAnthropic(args);
}

// ── Anthropic ────────────────────────────────────────────────────────
async function generateAnthropic(args: GenerateArgs): Promise<string | null> {
  const tools: Anthropic.Tool[] = args.tools.map((t) => ({
    name: t.name,
    description: t.description,
    input_schema: t.schema as Anthropic.Tool.InputSchema,
  }));
  const messages: Anthropic.MessageParam[] = args.history.map((m) => ({
    role: m.role,
    content: m.content,
  }));

  for (let round = 0; round < (args.maxRounds ?? 4); round++) {
    const resp = await anthropicClient.messages.create({
      model: args.model,
      max_tokens: args.maxTokens ?? 500,
      system: args.system,
      tools,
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
      return reply || null;
    }
    messages.push({ role: "assistant", content: resp.content });
    const results: Anthropic.ToolResultBlockParam[] = [];
    for (const tc of toolCalls) {
      const result = await args.executeTool(
        tc.name,
        tc.input as Record<string, unknown>,
      );
      results.push({
        type: "tool_result",
        tool_use_id: tc.id,
        content: result,
      });
    }
    messages.push({ role: "user", content: results });
  }
  console.warn("AI tool loop limit reached (anthropic)");
  return null;
}

// ── OpenAI (plain fetch — no extra dependency) ──────────────────────
interface OpenAIToolCall {
  id: string;
  function: { name: string; arguments: string };
}
interface OpenAIMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  tool_calls?: OpenAIToolCall[];
  tool_call_id?: string;
}

async function generateOpenAI(args: GenerateArgs): Promise<string | null> {
  if (!ENV.OPENAI_API_KEY) {
    throw new Error(
      "OPENAI_API_KEY is not set — add it in Render env vars to use OpenAI.",
    );
  }
  const tools = args.tools.map((t) => ({
    type: "function" as const,
    function: {
      name: t.name,
      description: t.description,
      parameters: t.schema,
    },
  }));
  const messages: OpenAIMessage[] = [
    { role: "system", content: args.system },
    ...args.history.map(
      (m) => ({ role: m.role, content: m.content }) as OpenAIMessage,
    ),
  ];

  for (let round = 0; round < (args.maxRounds ?? 4); round++) {
    const r = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${ENV.OPENAI_API_KEY}`,
      },
      body: JSON.stringify({
        model: args.model,
        max_completion_tokens: args.maxTokens ?? 500,
        messages,
        tools: tools.length ? tools : undefined,
      }),
      signal: AbortSignal.timeout(60000),
    });
    if (!r.ok) {
      throw new Error(
        `OpenAI API ${r.status}: ${(await r.text()).slice(0, 300)}`,
      );
    }
    const data = (await r.json()) as {
      choices: Array<{ message: OpenAIMessage }>;
    };
    const msg = data.choices[0]?.message;
    if (!msg) return null;

    if (!msg.tool_calls?.length) {
      return (msg.content ?? "").trim() || null;
    }
    messages.push(msg);
    for (const tc of msg.tool_calls) {
      let input: Record<string, unknown> = {};
      try {
        input = JSON.parse(tc.function.arguments || "{}") as Record<
          string,
          unknown
        >;
      } catch {
        /* leave empty */
      }
      const result = await args.executeTool(tc.function.name, input);
      messages.push({ role: "tool", content: result, tool_call_id: tc.id });
    }
  }
  console.warn("AI tool loop limit reached (openai)");
  return null;
}

// ── Live model lists for the admin panel ────────────────────────────
export async function listModels(provider: AiProvider): Promise<string[]> {
  try {
    if (provider === "openai") {
      if (!ENV.OPENAI_API_KEY) return [];
      const r = await fetch("https://api.openai.com/v1/models", {
        headers: { Authorization: `Bearer ${ENV.OPENAI_API_KEY}` },
        signal: AbortSignal.timeout(10000),
      });
      if (!r.ok) return [];
      const data = (await r.json()) as { data: Array<{ id: string }> };
      return data.data
        .map((m) => m.id)
        .filter(
          (id) =>
            /^(gpt-|o\d|chatgpt-)/.test(id) &&
            !/(audio|realtime|image|tts|transcribe|embed|moderation|search)/.test(
              id,
            ),
        )
        .sort();
    }
    // anthropic
    const r = await fetch("https://api.anthropic.com/v1/models?limit=100", {
      headers: {
        "x-api-key": ENV.ANTHROPIC_API_KEY,
        "anthropic-version": "2023-06-01",
      },
      signal: AbortSignal.timeout(10000),
    });
    if (!r.ok) return [];
    const data = (await r.json()) as { data: Array<{ id: string }> };
    return data.data.map((m) => m.id).sort();
  } catch {
    return [];
  }
}
