// Shared types for the Svastha Chat Lead Bot.

export type Platform = "facebook" | "instagram";
export type CallType = "sales" | "support";
export type Role = "user" | "assistant";

export interface BusinessConfig {
  name: string;
  description: string;
  offerings: string;
}

export interface BehaviorConfig {
  tone?: string;
  languages?: string;
  history_limit?: number;
  human_takeover_pause_hours?: number;
  flag_pause_hours?: number;
}

export interface Faq {
  q: string;
  a: string;
}

export interface AppConfig {
  business: BusinessConfig;
  behavior: BehaviorConfig;
  faqs?: Faq[];
}

export interface ChatMessage {
  role: Role;
  content: string;
}

/**
 * Owner-editable bot settings, stored in MongoDB and edited from /admin.
 * Anything set here overrides the matching value from config.yaml.
 */
export interface BotSettings {
  persona_name?: string; // e.g. "Priya"
  intro_line?: string; // how the bot introduces itself in the first message
  business_description?: string;
  offerings?: string;
  faqs_text?: string; // one per line: "Question | Answer"
  extra_rules?: string; // free-form rules appended to the prompt
  tone?: string;
  languages?: string;
  updated_at?: Date;
}

export interface LeadData {
  name: string;
  phone: string;
  preferred_time?: string; // sales calls only — support tickets have no callback time
  issue?: string; // support tickets: what the customer needs help with
  notes?: string;
}

export interface FlagData {
  reason: string;
  summary: string;
}

export interface LeadDoc {
  sender_id: string;
  platform: Platform;
  page_id: string;
  type: CallType;
  data: LeadData;
  booked: boolean;
  ts: Date;
}

export interface FlagDoc {
  sender_id: string;
  platform: Platform;
  data: FlagData;
  ts: Date;
}

// ── Meta webhook event shapes (only the fields we use) ──────────────
export interface MetaMessage {
  mid?: string;
  text?: string;
  is_echo?: boolean;
  app_id?: number | string;
  attachments?: Array<{ type?: string }>;
}

export interface MetaMessagingEvent {
  sender?: { id?: string };
  recipient?: { id?: string };
  message?: MetaMessage;
  message_edit?: { mid?: string; num_edit?: number };
  timestamp?: number;
}

export interface MetaWebhookBody {
  object?: string;
  entry?: Array<{
    id?: string;
    time?: number;
    // Facebook Page / old Instagram Messaging API
    messaging?: MetaMessagingEvent[];
    // Instagram API with Instagram Login uses changes array
    changes?: Array<{ field?: string; value?: MetaMessagingEvent }>;
  }>;
}
