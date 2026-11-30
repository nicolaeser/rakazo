import { getLogger } from "@rakazo/logging";
import type { Logger } from "chat";

/**
 * A Chat SDK adapter's logger that keeps only its warnings and errors, under `prefix`. Adapters
 * log routine work at info, some of it with message text.
 */
export function quietChatLogger(prefix: string): Logger {
  const logger: Logger = {
    child: () => logger,
    debug: () => undefined,
    info: () => undefined,
    warn: (message, bindings) => getLogger().warn(`${prefix}: ${message}`, logBindings(bindings)),
    error: (message, bindings) => getLogger().error(`${prefix}: ${message}`, logBindings(bindings)),
  };
  return logger;
}

function logBindings(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : undefined;
}
