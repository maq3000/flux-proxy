import type { HeaderPair, SessionDetail } from "../types/proxy";

export const API_KEY_HEADER_NAMES = new Set([
  "x-api-key",
  "api-key",
  "apikey",
  "x-auth-token",
  "x-access-token",
  "x-goog-api-key",
  "anthropic-api-key",
  "openai-organization",
]);

const MAX_AUTH_BADGE_BODY_CHARS = 64 * 1024;
const AUTH_QUERY_PARAM_RE =
  /^(api[_-]?key|access[_-]?token|token|auth|jwt|secret|sig)$/i;

export function isSseSession(detail: SessionDetail): boolean {
  const ct = detail.summary.contentType.toLowerCase();
  if (ct.includes("text/event-stream")) return true;
  if (detail.sseEvents && detail.sseEvents.length > 0) return true;
  const accept = detail.requestHeaders.find(
    (h) => h.name.toLowerCase() === "accept"
  )?.value;
  if (
    accept?.toLowerCase().includes("text/event-stream") &&
    detail.responseBodyText?.includes("data:")
  ) {
    return true;
  }
  return false;
}

export function hasMultipartOrFormPayload(
  headers: HeaderPair[],
  bodyBase64: string,
  bodyOffloaded = false,
  bodyText?: string | null
): boolean {
  if (!bodyBase64 && !bodyOffloaded && !bodyText) return false;
  const ct =
    headers
      .find((h) => h.name.toLowerCase() === "content-type")
      ?.value.toLowerCase() ?? "";
  return (
    ct.includes("multipart/") ||
    ct.includes("application/x-www-form-urlencoded")
  );
}

export function hasProtobufOrGrpcContentType(headers: HeaderPair[]): boolean {
  const ct =
    headers
      .find((h) => h.name.toLowerCase() === "content-type")
      ?.value.toLowerCase() ?? "";
  return (
    ct.includes("application/grpc") ||
    ct.includes("protobuf") ||
    ct.includes("application/x-proto") ||
    ct.includes("application/vnd.google.protobuf")
  );
}

/**
 * Lightweight O(headers + query) check for Auth tab badge rendering without
 * decoding JWTs or parsing large response bodies (`PERF-04`).
 */
export function hasAuthSignals(detail: SessionDetail): boolean {
  for (const h of detail.requestHeaders) {
    const lower = h.name.toLowerCase();
    if (
      lower === "authorization" ||
      lower === "proxy-authorization" ||
      API_KEY_HEADER_NAMES.has(lower)
    ) {
      return true;
    }
  }
  for (const h of detail.responseHeaders) {
    const lower = h.name.toLowerCase();
    if (lower === "www-authenticate" || lower === "proxy-authenticate") {
      return true;
    }
  }
  if (detail.summary.url.includes("?")) {
    try {
      const u = new URL(detail.summary.url);
      for (const key of u.searchParams.keys()) {
        if (AUTH_QUERY_PARAM_RE.test(key)) {
          return true;
        }
      }
    } catch {
      // ignore malformed URLs
    }
  }
  if (
    detail.responseBodyText &&
    detail.responseBodyText.length <= MAX_AUTH_BADGE_BODY_CHARS &&
    detail.summary.contentType.toLowerCase().includes("json") &&
    (detail.responseBodyText.includes("access_token") ||
      detail.responseBodyText.includes("id_token") ||
      detail.responseBodyText.includes("invalid_grant"))
  ) {
    return true;
  }
  return false;
}

/**
 * Lightweight O(headers) check for Caching tab badge rendering without parsing
 * Cache-Control directives or HTTP dates (`PERF-04`).
 */
export function hasCachingSignals(detail: SessionDetail): boolean {
  if (detail.summary.status === 304) return true;
  for (const h of detail.requestHeaders) {
    const lower = h.name.toLowerCase();
    if (
      (lower === "cache-control" ||
        lower === "if-none-match" ||
        lower === "if-modified-since") &&
      h.value.length > 0
    ) {
      return true;
    }
  }
  for (const h of detail.responseHeaders) {
    const lower = h.name.toLowerCase();
    if (
      (lower === "cache-control" ||
        lower === "etag" ||
        lower === "last-modified" ||
        lower === "expires" ||
        lower === "vary") &&
      h.value.length > 0
    ) {
      return true;
    }
  }
  return false;
}
