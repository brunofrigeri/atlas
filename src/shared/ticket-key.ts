/**
 * The ticket a prompt is about.
 *
 * `/work SCHED-4717` starts work on a ticket, and atlas knew nothing about it: the session stayed
 * "No ticket" while every screen that groups by ticket looked past it. The key is right there in
 * the prompt, so read it.
 *
 * Deliberately only at the front, after an optional slash command. A key mentioned in passing
 * ("same bug as SCHED-1200") is a reference, not a subject, and attaching a session to the wrong
 * ticket is worse than leaving it loose.
 */
const LEADING_KEY = /^(?:\/[\w:-]+\s+)?([A-Z][A-Z0-9]+-\d+)\b/

export function ticketKeyOf(prompt: string): string | null {
  return LEADING_KEY.exec(prompt.trim())?.[1] ?? null
}
