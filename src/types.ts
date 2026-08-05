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
  // AI engine (admin panel → AI Settings)
  ai_provider?: "anthropic" | "openai";
  ai_model?: string;
  // Comments (admin panel → Comments)
  comments_enabled?: boolean; // master switch for all comment handling
  comment_ai_enabled?: boolean; // AI moderation of comments
  comment_ai_rules?: string; // owner-trained rules for the comment AI
  comment_allow_delete?: boolean; // allow the AI to delete comments
  keyword_rules_text?: string; // one per line: keyword | DM message | optional public reply
  updated_at?: Date;
}

export interface CommentActionLog {
  platform: Platform;
  page_id: string;
  comment_id: string;
  post_id?: string;
  from_name?: string;
  from_id?: string;
  text: string;
  actions: string[]; // e.g. ["dm_sent", "deleted"], ["keyword:PLAN → dm"], ["ignored"]
  ts: Date;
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

/** Comment webhook payloads (FB "feed" change / IG "comments" change). */
export interface MetaCommentValue {
  // Facebook feed change
  item?: string; // "comment"
  verb?: string; // "add" | "edited" | "remove"
  comment_id?: string;
  post_id?: string;
  message?: string;
  from?: { id?: string; name?: string; username?: string };
  // Instagram comments change
  id?: string; // IG comment id
  text?: string;
  media?: { id?: string };
}

export interface MetaWebhookBody {
  object?: string;
  entry?: Array<{
    id?: string;
    time?: number;
    // Facebook Page / old Instagram Messaging API
    messaging?: MetaMessagingEvent[];
    // Instagram API with Instagram Login + comment events use changes array
    changes?: Array<{
      field?: string;
      value?: MetaMessagingEvent & MetaCommentValue;
    }>;
  }>;
}
