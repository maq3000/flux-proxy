import type { SessionSummary } from "../types/proxy";
import { formatDuration } from "./formatters";

function isFiniteNonNeg(val: unknown): val is number {
  return typeof val === "number" && Number.isFinite(val) && val >= 0;
}

export function formatMsPrecise(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return "—";
  if (ms >= 1000) return `${(ms / 1000).toFixed(2)} s`;
  if (ms === 0) return "0.00 ms";
  if (ms < 1) return `${ms.toFixed(3)} ms`;
  return `${ms.toFixed(2)} ms`;
}

/**
 * Formats an ISO-8601 / RFC-3339 timestamp string into Fiddler's `HH:mm:ss.SSSSSS` clock format.
 */
export function formatFiddlerClock(iso: string): string {
  const trimmed = iso.trim();
  const timeMatch = trimmed.match(/T(\d{2}:\d{2}:\d{2})(?:\.(\d+))?/i);
  if (timeMatch) {
    const hms = timeMatch[1];
    const frac = (timeMatch[2] ?? "").padEnd(6, "0").slice(0, 6);
    return `${hms}.${frac}`;
  }
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms)) return trimmed;
  const d = new Date(ms);
  const hh = String(d.getUTCHours()).padStart(2, "0");
  const mm = String(d.getUTCMinutes()).padStart(2, "0");
  const ss = String(d.getUTCSeconds()).padStart(2, "0");
  const us = `${String(d.getUTCMilliseconds()).padStart(3, "0")}000`;
  return `${hh}:${mm}:${ss}.${us}`;
}

export function parseIsoEpochMsPrecise(iso: string): number {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return NaN;
  const fracMatch = iso.match(/\.(\d+)/);
  if (!fracMatch) return ms;
  const padded = fracMatch[1].padEnd(6, "0").slice(0, 6);
  const microsRemainder = Number(padded.slice(3, 6));
  return Number.isFinite(microsRemainder) ? ms + microsRemainder / 1000 : ms;
}

/**
 * Parses a `SessionSummary.timestamp` string into epoch milliseconds (or ms-of-day
 * for legacy clock-only `HH:mm:ss.SSS` values). Returns `NaN` if unparseable.
 */
export function parseSessionTimestampMs(timestamp: string): number {
  const trimmed = timestamp.trim();
  if (!trimmed) return NaN;

  const isoMs = parseIsoEpochMsPrecise(trimmed);
  if (Number.isFinite(isoMs)) return isoMs;

  const clockMatch = trimmed.match(/^(\d{1,2}):(\d{2}):(\d{2})(?:\.(\d+))?$/);
  if (clockMatch) {
    const hh = Number(clockMatch[1]);
    const mm = Number(clockMatch[2]);
    const ss = Number(clockMatch[3]);
    const fracRaw = clockMatch[4] ?? "";
    const fracMs =
      fracRaw.length > 0
        ? Number(fracRaw.padEnd(6, "0").slice(0, 6)) / 1000
        : 0;
    if (
      Number.isFinite(hh) &&
      Number.isFinite(mm) &&
      Number.isFinite(ss) &&
      Number.isFinite(fracMs)
    ) {
      return (hh * 3600 + mm * 60 + ss) * 1000 + fracMs;
    }
  }

  return NaN;
}

const sessionTimestampMsCache = new WeakMap<
  SessionSummary,
  { raw: string; ms: number }
>();

/**
 * Returns the cached numeric epoch/ms-of-day timestamp for a `SessionSummary`,
 * parsing `session.timestamp` at most once per `(session, rawString)` object.
 */
export function getCachedSessionTimestampMs(session: SessionSummary): number {
  if (typeof session.timestampMs === "number") {
    return session.timestampMs;
  }
  const cached = sessionTimestampMsCache.get(session);
  if (cached && cached.raw === session.timestamp) {
    return cached.ms;
  }
  const parsed = parseSessionTimestampMs(session.timestamp);
  sessionTimestampMsCache.set(session, { raw: session.timestamp, ms: parsed });
  return parsed;
}

/**
 * Pre-warms the numeric timestamp cache when a session enters `useProxyStore`.
 */
export function warmSessionTimestampCache(session: SessionSummary): number {
  return getCachedSessionTimestampMs(session);
}

/**
 * Formats a concise multi-phase tooltip string for TrafficGrid's `Time` cell.
 */
export function formatTimeCellTooltip(
  session: SessionSummary,
  prefixLabel?: string | null
): string {
  const parts: string[] = [];
  if (prefixLabel) parts.push(prefixLabel);

  parts.push(`Total: ${formatDuration(session.durationMs)}`);

  const phases: string[] = [];
  if (isFiniteNonNeg(session.dnsMs)) {
    phases.push(`DNS ${formatMsPrecise(session.dnsMs)}`);
  }
  if (isFiniteNonNeg(session.connectMs)) {
    phases.push(`TCP ${formatMsPrecise(session.connectMs)}`);
  }
  if (isFiniteNonNeg(session.tlsMs)) {
    phases.push(`TLS ${formatMsPrecise(session.tlsMs)}`);
  }
  if (isFiniteNonNeg(session.ttfbMs)) {
    phases.push(`TTFB ${formatMsPrecise(session.ttfbMs)}`);
  }
  if (isFiniteNonNeg(session.receiveMs)) {
    phases.push(`Recv ${formatMsPrecise(session.receiveMs)}`);
  }

  if (phases.length > 0) {
    parts.push(phases.join(" · "));
  }
  if (session.serverConnReused === true) {
    parts.push("Connection: Reused");
  } else if (session.serverConnReused === false) {
    parts.push("Connection: Cold");
  }
  if (session.serverIp) {
    parts.push(`Server IP: ${session.serverIp}`);
  }

  return parts.join("\n");
}
