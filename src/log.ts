import { pino, type Logger } from "pino";

export type { Logger };

// Logs go to stderr so CLI output on stdout stays pipeable.
export function createLogger(level: string): Logger {
  return pino({ level, base: { app: "clerk" } }, pino.destination(2));
}
