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

export interface LeadData {
  name: string;
  phone: string;
  preferred_time: string;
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
