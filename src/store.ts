// MongoDB storage: conversation history, dedup, human-pause state, leads, flags.
import { MongoClient, ObjectId, type Db } from "mongodb";
import type {
  BotSettings,
  ChatMessage,
  CommentActionLog,
  FlagData,
  FlagDoc,
  LeadData,
  LeadDoc,
  Platform,
  Role,
} from "./types.js";

export class Store {
  private client: MongoClient;
  private dbName: string;
  private db!: Db;

  constructor(uri: string, dbName = "svastha_chatbot") {
    this.client = new MongoClient(uri);
    this.dbName = dbName;
  }

  async init(): Promise<void> {
    await this.client.connect();
    this.db = this.client.db(this.dbName);
    // auto-expire dedup records after 3 days
    await this.db
      .collection("seen_mids")
      .createIndex({ ts: 1 }, { expireAfterSeconds: 259200 });
    await this.db.collection("messages").createIndex({ sender_id: 1, ts: 1 });
    await this.db
      .collection("paused")
      .createIndex({ sender_id: 1 }, { unique: true });
    await this.db.collection("leads").createIndex({ ts: -1 });
    // own-message echoes: keep 30 min, then auto-expire
    await this.db
      .collection("outgoing_echo")
      .createIndex({ ts: 1 }, { expireAfterSeconds: 1800 });
    await this.db
      .collection("outgoing_echo")
      .createIndex({ recipient_id: 1, key: 1 });
    // durable reply queue
    await this.db.collection("pending_replies").createIndex({ due_at: 1 });
    console.log(`MongoDB connected (db: ${this.dbName})`);
  }

  /** Returns true if this message id was already processed (and records it if not). */
  async seenMessage(mid: string): Promise<boolean> {
    try {
      await this.db
        .collection("seen_mids")
        .insertOne({ _id: mid as never, ts: new Date() });
      return false;
    } catch (err) {
      if ((err as { code?: number }).code === 11000) return true; // duplicate key → already seen
      throw err;
    }
  }

  async addMessage(
    senderId: string,
    platform: Platform,
    role: Role,
    content: string,
  ): Promise<void> {
    await this.db.collection("messages").insertOne({
      sender_id: senderId,
      platform,
      role,
      content,
      ts: new Date(),
    });
  }

  async getHistory(senderId: string, limit = 30): Promise<ChatMessage[]> {
    const rows = await this.db
      .collection<{ role: Role; content: string }>("messages")
      .find({ sender_id: senderId })
      .sort({ ts: -1 })
      .limit(limit)
      .toArray();
    rows.reverse();
    // Claude requires the first message to be from the user
    while (rows.length && rows[0]!.role !== "user") rows.shift();
    // merge consecutive same-role turns
    const merged: ChatMessage[] = [];
    for (const m of rows) {
      const last = merged[merged.length - 1];
      if (last && last.role === m.role) {
        last.content += "\n" + m.content;
      } else {
        merged.push({ role: m.role, content: m.content });
      }
    }
    return merged;
  }

  async pauseUser(senderId: string, hours = 12): Promise<void> {
    await this.db
      .collection("paused")
      .updateOne(
        { sender_id: senderId },
        { $set: { until: new Date(Date.now() + hours * 3600 * 1000) } },
        { upsert: true },
      );
  }

  async isPaused(senderId: string): Promise<boolean> {
    const row = await this.db
      .collection<{ until: Date }>("paused")
      .findOne({ sender_id: senderId });
    return !!(row && row.until > new Date());
  }

  /**
   * Save a lead and return its MongoDB _id string.
   * The caller saves immediately as booked=true so the user always gets a
   * success confirmation; the background webhook task calls
   * updateLeadWebhookStatus to flip it to false on a real delivery failure.
   */
  async saveLead(
    senderId: string,
    platform: Platform,
    pageId: string,
    type: "sales" | "support",
    data: LeadData,
    booked: boolean,
  ): Promise<string> {
    const result = await this.db.collection("leads").insertOne({
      sender_id: senderId,
      platform,
      page_id: pageId,
      type,
      data,
      booked,
      ts: new Date(),
    });
    return result.insertedId.toString();
  }

  /** Update the webhook delivery status for a lead after async dispatch. */
  async updateLeadWebhookStatus(
    leadId: string,
    booked: boolean,
  ): Promise<void> {
    await this.db
      .collection("leads")
      .updateOne({ _id: new ObjectId(leadId) }, { $set: { booked } });
  }

  async saveFlag(
    senderId: string,
    platform: Platform,
    data: FlagData,
  ): Promise<void> {
    await this.db.collection("flags").insertOne({
      sender_id: senderId,
      platform,
      data,
      ts: new Date(),
    });
  }

  // ── For the admin page ────────────────────────────────────────────
  async recentLeads(limit = 50): Promise<LeadDoc[]> {
    return this.db
      .collection<LeadDoc>("leads")
      .find()
      .sort({ ts: -1 })
      .limit(limit)
      .toArray();
  }

  async recentFlags(limit = 50): Promise<FlagDoc[]> {
    return this.db
      .collection<FlagDoc>("flags")
      .find()
      .sort({ ts: -1 })
      .limit(limit)
      .toArray();
  }

  async stats(): Promise<{ leads: number; flags: number; messages: number }> {
    const [leads, flags, messages] = await Promise.all([
      this.db.collection("leads").countDocuments(),
      this.db.collection("flags").countDocuments(),
      this.db.collection("messages").countDocuments(),
    ]);
    return { leads, flags, messages };
  }

  // ── Owner-editable bot settings (edited from /admin) ─────────────
  private settingsCache: { value: BotSettings; at: number } | null = null;

  async getSettings(): Promise<BotSettings> {
    if (this.settingsCache && Date.now() - this.settingsCache.at < 60_000) {
      return this.settingsCache.value;
    }
    const doc = await this.db
      .collection<BotSettings & { _id: string }>("settings")
      .findOne({ _id: "bot" } as never);
    const value = (doc ?? {}) as BotSettings;
    this.settingsCache = { value, at: Date.now() };
    return value;
  }

  async saveSettings(settings: BotSettings): Promise<void> {
    await this.db
      .collection("settings")
      .updateOne(
        { _id: "bot" } as never,
        { $set: { ...settings, updated_at: new Date() } },
        { upsert: true },
      );
    this.settingsCache = null; // take effect immediately
  }

  // ── Comment engine ────────────────────────────────────────────────
  async logCommentAction(entry: Omit<CommentActionLog, "ts">): Promise<void> {
    await this.db
      .collection("comment_log")
      .insertOne({ ...entry, ts: new Date() });
  }

  async recentCommentActions(limit = 100): Promise<CommentActionLog[]> {
    return this.db
      .collection<CommentActionLog>("comment_log")
      .find()
      .sort({ ts: -1 })
      .limit(limit)
      .toArray();
  }

  /** Full transcript for one user (for the admin Conversations page). */
  async getTranscript(
    senderId: string,
    limit = 200,
  ): Promise<{ role: Role; content: string; ts: Date }[]> {
    const rows = await this.db
      .collection<{ role: Role; content: string; ts: Date }>("messages")
      .find({ sender_id: senderId })
      .sort({ ts: -1 })
      .limit(limit)
      .toArray();
    return rows.reverse();
  }

  /** Reset a user's conversation history and unpause them (for testing) */
  async resetUser(senderId: string): Promise<void> {
    await Promise.all([
      this.db.collection("messages").deleteMany({ sender_id: senderId }),
      this.db.collection("paused").deleteOne({ sender_id: senderId }),
      this.db.collection("seen_mids").deleteMany({}), // clear dedup so messages can be reprocessed
    ]);
  }

  /** List all unique sender IDs that have messages */
  async listUsers(): Promise<
    { sender_id: string; platform: string; count: number; last: Date }[]
  > {
    return this.db
      .collection("messages")
      .aggregate([
        {
          $group: {
            _id: { sender_id: "$sender_id", platform: "$platform" },
            count: { $sum: 1 },
            last: { $max: "$ts" },
          },
        },
        {
          $project: {
            _id: 0,
            sender_id: "$_id.sender_id",
            platform: "$_id.platform",
            count: 1,
            last: 1,
          },
        },
        { $sort: { last: -1 } },
      ])
      .toArray() as Promise<
      { sender_id: string; platform: string; count: number; last: Date }[]
    >;
  }

  async ping(): Promise<boolean> {
    try {
      await this.db.command({ ping: 1 });
      return true;
    } catch {
      return false;
    }
  }

  // ── Own-message echo tracking ─────────────────────────────────────
  // Meta does not reliably set `app_id` on echoes of messages OUR app sent.
  // Without this, the bot mistakes its own reply for "a human replied" and
  // pauses itself for 12h — the #1 cause of replies stopping. We record every
  // outgoing reply and ignore echoes that match one.
  private static echoKey(text: string): string {
    return text.replace(/\s+/g, " ").trim().slice(0, 300).toLowerCase();
  }

  async recordOutgoing(recipientId: string, text: string): Promise<void> {
    await this.db.collection("outgoing_echo").insertOne({
      recipient_id: recipientId,
      key: Store.echoKey(text),
      ts: new Date(),
    });
  }

  async isOwnEcho(recipientId: string, text: string): Promise<boolean> {
    const row = await this.db.collection("outgoing_echo").findOne({
      recipient_id: recipientId,
      key: Store.echoKey(text),
    });
    return Boolean(row);
  }

  // ── Durable reply queue (survives restarts / retries failures) ────
  /** Queue (or re-arm) a reply for this sender, due after debounceMs. */
  async enqueueReply(
    senderId: string,
    platform: Platform,
    pageId: string,
    debounceMs: number,
  ): Promise<void> {
    await this.db.collection("pending_replies").updateOne(
      { _id: senderId as never },
      {
        $set: {
          sender_id: senderId,
          platform,
          page_id: pageId,
          due_at: new Date(Date.now() + debounceMs),
          locked_until: null,
        },
        $setOnInsert: { attempts: 0, created_at: new Date() },
      },
      { upsert: true },
    );
  }

  /** Atomically claim one due job (lock prevents double-processing). */
  async claimDueReply(lockMs = 120_000): Promise<{
    sender_id: string;
    platform: Platform;
    page_id: string;
    attempts: number;
  } | null> {
    const now = new Date();
    const doc = await this.db.collection("pending_replies").findOneAndUpdate(
      {
        due_at: { $lte: now },
        $or: [{ locked_until: null }, { locked_until: { $lte: now } }],
      },
      { $set: { locked_until: new Date(Date.now() + lockMs) } },
      { sort: { due_at: 1 }, returnDocument: "after" },
    );
    const d = (doc as unknown as { value?: unknown }) ?? null;
    const value = (
      d && "value" in (d as object) ? (d as { value: unknown }).value : doc
    ) as {
      sender_id: string;
      platform: Platform;
      page_id: string;
      attempts?: number;
    } | null;
    if (!value?.sender_id) return null;
    return {
      sender_id: value.sender_id,
      platform: value.platform,
      page_id: value.page_id,
      attempts: value.attempts ?? 0,
    };
  }

  async completeReply(senderId: string): Promise<void> {
    await this.db
      .collection("pending_replies")
      .deleteOne({ _id: senderId as never });
  }

  /** Reschedule with backoff; give up (and report) after maxAttempts. */
  async failReply(senderId: string, maxAttempts = 5): Promise<number> {
    const backoffMs = [15_000, 60_000, 300_000, 900_000, 1_800_000];
    const doc = await this.db
      .collection<{ attempts?: number }>("pending_replies")
      .findOne({ _id: senderId as never });
    const attempts = (doc?.attempts ?? 0) + 1;
    if (attempts >= maxAttempts) {
      await this.db
        .collection("pending_replies")
        .deleteOne({ _id: senderId as never });
      return attempts;
    }
    await this.db.collection("pending_replies").updateOne(
      { _id: senderId as never },
      {
        $set: {
          attempts,
          due_at: new Date(Date.now() + (backoffMs[attempts - 1] ?? 1_800_000)),
          locked_until: null,
        },
      },
    );
    return attempts;
  }

  async pendingReplyCount(): Promise<number> {
    return this.db.collection("pending_replies").countDocuments();
  }

  /**
   * Safety net: conversations whose last message is from the customer and older
   * than `olderThanMs`, with nothing queued — i.e. a reply was silently lost.
   */
  async findUnansweredConversations(
    olderThanMs = 90_000,
    limit = 25,
  ): Promise<{ sender_id: string; platform: Platform }[]> {
    const cutoff = new Date(Date.now() - olderThanMs);
    const rows = await this.db
      .collection("messages")
      .aggregate([
        { $sort: { ts: -1 } },
        {
          $group: {
            _id: "$sender_id",
            role: { $first: "$role" },
            platform: { $first: "$platform" },
            last: { $first: "$ts" },
          },
        },
        {
          $match: {
            role: "user",
            last: { $lt: cutoff, $gt: new Date(Date.now() - 6 * 3600_000) },
          },
        },
        { $limit: limit },
      ])
      .toArray();
    return rows.map((r) => ({
      sender_id: String(r._id),
      platform: (r.platform as Platform) ?? "facebook",
    }));
  }
}
