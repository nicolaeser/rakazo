import {
  deadlineSignal,
  MAX_RETRY_AFTER_MS,
  parseRetryAfter,
  readBoundedJsonResponse,
} from "@rakazo/core";
import { MESSAGING_SEND_TIMEOUT_MS } from "../../../messaging/messaging-platform-descriptor.js";

/** Passed to the adapter as well, which would otherwise take a base URL from the environment. */
export const DISCORD_API_URL = "https://discord.com/api/v10";

/** The form Discord asks every client to identify itself in. */
const USER_AGENT = "DiscordBot (https://github.com/elie222/rakazo, 0.1)";
const MAX_ERROR_BYTES = 64 * 1024;

/**
 * Discord answered a request with an error. `status` and `retryAfterMs` are where the shared
 * retry policy reads them, and `retryAfter`, in seconds, where the messaging surface does.
 */
export class DiscordApiError extends Error {
  override readonly name = "DiscordApiError";

  constructor(
    readonly status: number,
    /** Discord's own error code, which says more than the status does. */
    readonly code: number | undefined,
    readonly retryAfterMs: number | undefined,
    /** The rate limit holds every request of the bot, not only this route's. */
    readonly global = false,
  ) {
    // Without the answer's text, which can quote what was sent.
    super(`Discord refused the request (${status}${code === undefined ? "" : `, code ${code}`})`);
  }

  get retryAfter(): number | undefined {
    return this.retryAfterMs === undefined ? undefined : this.retryAfterMs / 1000;
  }
}

export type DiscordRequest = (
  path: string,
  request: {
    method: string;
    /** A form goes out as it is, anything else as JSON. */
    body?: unknown;
    timeoutMs?: number;
    /** Ends the request sooner than its time limit does. */
    signal?: AbortSignal;
  },
) => Promise<Response>;

/**
 * When each bot's global rate limit ends, once Discord said it was reached. Every client of the
 * bot in this process reads it: a request sent before then is refused, and too many refused
 * requests from one address get it shut out of Discord for every server.
 */
const globallyLimitedUntil = new Map<string, number>();

/**
 * Calls the Discord API as the bot. Every request is bounded, so one that hangs cannot stall the
 * outbox, and an error keeps Discord's code and the wait a rate limit asks for. While the bot's
 * global rate limit holds, a request fails at once with what is left of the wait.
 */
export function discordApi(botToken: string, fetcher: typeof fetch = fetch): DiscordRequest {
  return async (path, { method, body, timeoutMs = MESSAGING_SEND_TIMEOUT_MS, signal }) => {
    const limitedMs = (globallyLimitedUntil.get(botToken) ?? 0) - Date.now();
    if (limitedMs > 0) throw new DiscordApiError(429, undefined, limitedMs, true);
    globallyLimitedUntil.delete(botToken);
    const form = body instanceof FormData;
    const response = await fetcher(`${DISCORD_API_URL}${path}`, {
      method,
      headers: {
        authorization: `Bot ${botToken}`,
        "user-agent": USER_AGENT,
        ...(body === undefined || form ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: form ? body : JSON.stringify(body) }),
      signal: deadlineSignal(timeoutMs, signal),
    });
    if (response.ok) return response;
    const error = await apiError(response);
    if (error.global && error.retryAfterMs)
      globallyLimitedUntil.set(botToken, Date.now() + error.retryAfterMs);
    throw error;
  };
}

async function apiError(response: Response): Promise<DiscordApiError> {
  let answer: unknown;
  try {
    answer = await readBoundedJsonResponse<unknown>(response, MAX_ERROR_BYTES);
  } catch {
    // An answer from in front of the API, such as a proxy's error page, is not JSON. Its status
    // and headers still say what happened.
  }
  const {
    code,
    retry_after: seconds,
    global,
  } = (typeof answer === "object" && answer !== null ? answer : {}) as {
    code?: unknown;
    retry_after?: unknown;
    global?: unknown;
  };
  const waitMs =
    typeof seconds === "number" && Number.isFinite(seconds) && seconds > 0
      ? Math.min(seconds * 1000, MAX_RETRY_AFTER_MS)
      : parseRetryAfter(response.headers.get("retry-after"));
  return new DiscordApiError(
    response.status,
    typeof code === "number" ? code : undefined,
    waitMs,
    response.status === 429 &&
      (global === true || response.headers.get("x-ratelimit-global") === "true"),
  );
}
