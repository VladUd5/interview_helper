import pino, { type Logger } from 'pino';

/** pino logger whose output lines are pushed into `lines`. */
export function captureLog(lines: string[]): Logger {
  return pino({ level: 'trace' }, { write: (s: string) => void lines.push(s) });
}
