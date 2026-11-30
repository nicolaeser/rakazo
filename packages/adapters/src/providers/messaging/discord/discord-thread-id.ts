/**
 * The Discord adapter's thread ids, read without loading its SDK:
 * `discord:<server id>:<channel id>[:<thread id>]`. A direct message has `@me` in place of a
 * server. A thread is a channel of its own, addressed under the channel it was started in.
 */
const DIRECT = "@me";

/** A Discord id: an unsigned 64-bit number written out in decimal. */
const SNOWFLAKE = /^\d{17,20}$/;

export function isSnowflake(value: unknown): value is string {
  return typeof value === "string" && SNOWFLAKE.test(value);
}

export interface DiscordThread {
  /** The server the channel is in; null in a direct message. */
  guildId: string | null;
  /** The channel or direct message, the same for every thread in it. */
  channelId: string;
  /** The thread in that channel; null for the channel itself. */
  threadId: string | null;
}

/** Null for an id the adapter did not write. */
export function discordThread(threadId: string): DiscordThread | null {
  const [provider, guild, channel, thread, ...rest] = threadId.split(":");
  if (provider !== "discord" || rest.length > 0) return null;
  if (guild !== DIRECT && !isSnowflake(guild)) return null;
  if (!isSnowflake(channel) || (thread !== undefined && !isSnowflake(thread))) return null;
  return {
    guildId: guild === DIRECT ? null : guild,
    channelId: channel,
    threadId: thread ?? null,
  };
}

/** The id of a thread in a server channel. A direct message has no threads and stays as it is. */
export function discordReplyThread(threadId: string, replyThreadId: string): string {
  const room = discordThread(threadId);
  if (!room?.guildId || !isSnowflake(replyThreadId)) return threadId;
  return `discord:${room.guildId}:${room.channelId}:${replyThreadId}`;
}
