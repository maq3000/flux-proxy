import type {
  DiffTabId,
  HeaderPair,
  SessionDetail,
} from "../types/proxy";
import {
  formatBytes,
  parseCookies,
  parseQueryParams,
  statusReasonPhrase,
} from "./formatters";
import { MAX_MONACO_RENDER_BYTES } from "./monacoLimits";
import { inspectJwt } from "./textWizard";
import {
  hexToRgba,
  sanitizeMarkedColor,
  SESSION_MARK_PALETTE,
  type SessionMarkPreset,
} from "./colorUtils";

export {
  hexToRgba,
  sanitizeMarkedColor,
  SESSION_MARK_PALETTE,
  type SessionMarkPreset,
};

export const QUICK_COMMENT_SUGGESTIONS: string[] = [
  "Кейс с протухшим токеном",
  "Эталонный успешный запрос (200 OK)",
  "Ошибка валидации пейлоада (422)",
  "Проблема с Set-Cookie / CSRF",
  "Медленный ответ апстрима",
];

const VOLATILE_HEADER_NAMES = new Set([
  "date",
  "x-request-id",
  "x-correlation-id",
  "x-trace-id",
  "x-amzn-trace-id",
  "cf-ray",
  "age",
  "server-timing",
  "etag",
  "last-modified",
  "if-none-match",
  "if-modified-since",
  "content-length",
]);

export interface DiffNormalizationOptions {
  sortKeysAndHeaders: boolean;
  ignoreVolatileHeaders: boolean;
}

export interface DiffOffloadedSides {
  leftRequest?: boolean;
  rightRequest?: boolean;
  leftResponse?: boolean;
  rightResponse?: boolean;
}

export interface DiffSectionPayload {
  original: string;
  modified: string;
  language: string;
  hasDiff: boolean;
  offloadedSides?: DiffOffloadedSides;
}

export type SessionDiffBundle = Record<DiffTabId, DiffSectionPayload>;

function sortJsonValueDeep(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortJsonValueDeep);
  }
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort((a, b) => a.localeCompare(b))) {
      sorted[key] = sortJsonValueDeep(record[key]);
    }
    return sorted;
  }
  return value;
}

function isBodyUnloadedOffloaded(
  bodyText: string | null | undefined,
  bodyBase64: string,
  bodyOffloaded?: boolean
): boolean {
  return Boolean(bodyOffloaded) && !bodyBase64 && (!bodyText || !bodyText.trim());
}

function formatBodyForDiff(
  bodyText: string | null | undefined,
  bodyBase64: string,
  contentType: string,
  sortKeys: boolean,
  bodyOffloaded = false,
  declaredSizeBytes?: number | null
): { text: string; isJson: boolean; isXml: boolean; isOffloaded: boolean } {
  const ctLower = contentType.toLowerCase();

  if (isBodyUnloadedOffloaded(bodyText, bodyBase64, bodyOffloaded)) {
    const sizeText =
      typeof declaredSizeBytes === "number" && declaredSizeBytes > 0
        ? ` (${formatBytes(declaredSizeBytes)})`
        : "";
    return {
      text: `[Тело выгружено в SQLite${sizeText} — нажмите «Догрузить тела» для точного сравнения]`,
      isJson: false,
      isXml: false,
      isOffloaded: true,
    };
  }

  if (!bodyText || !bodyText.trim()) {
    if (bodyBase64) {
      const approxBytes = Math.floor((bodyBase64.length * 3) / 4);
      return {
        text: `[Binary payload: ${formatBytes(approxBytes)} • Base64 prefix: ${bodyBase64.slice(0, 96)}${bodyBase64.length > 96 ? "..." : ""}]`,
        isJson: false,
        isXml: false,
        isOffloaded: false,
      };
    }
    return { text: "", isJson: false, isXml: false, isOffloaded: false };
  }

  // Pretty-print JSON payloads (and optionally canonicalize key order)
  const trimmed = bodyText.trim();
  const isJsonLike =
    ctLower.includes("json") ||
    trimmed.startsWith("{") ||
    trimmed.startsWith("[");
  const isXmlLike =
    ctLower.includes("xml") ||
    ctLower.includes("html") ||
    trimmed.startsWith("<");

  if (bodyText.length > MAX_MONACO_RENDER_BYTES) {
    return {
      text: bodyText,
      isJson: isJsonLike,
      isXml: isXmlLike,
      isOffloaded: false,
    };
  }

  if (isJsonLike) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      const normalized = sortKeys ? sortJsonValueDeep(parsed) : parsed;
      return {
        text: JSON.stringify(normalized, null, 2),
        isJson: true,
        isXml: false,
        isOffloaded: false,
      };
    } catch {
      // fall through if malformed JSON
    }
  }

  // Format URL-encoded form bodies one field per line for crisp line-by-line diffs
  if (
    ctLower.includes("application/x-www-form-urlencoded") ||
    (!trimmed.includes("\n") &&
      trimmed.includes("=") &&
      trimmed.includes("&") &&
      !trimmed.startsWith("<"))
  ) {
    try {
      const params = new URLSearchParams(trimmed);
      const entries: [string, string][] = [];
      params.forEach((v, k) => entries.push([k, v]));
      if (entries.length > 0) {
        if (sortKeys) {
          entries.sort((a, b) => a[0].localeCompare(b[0]));
        }
        return {
          text: entries.map(([k, v]) => `${k} = ${v}`).join("\n"),
          isJson: false,
          isXml: false,
          isOffloaded: false,
        };
      }
    } catch {
      // fall through
    }
  }

  return {
    text: bodyText,
    isJson: false,
    isXml: ctLower.includes("xml") || trimmed.startsWith("<?xml"),
    isOffloaded: false,
  };
}

function normalizeHeadersForDiff(
  headers: HeaderPair[],
  opts: DiffNormalizationOptions
): HeaderPair[] {
  let list = headers.filter((h) => {
    if (!opts.ignoreVolatileHeaders) return true;
    return !VOLATILE_HEADER_NAMES.has(h.name.trim().toLowerCase());
  });

  if (opts.sortKeysAndHeaders) {
    list = [...list].sort((a, b) => {
      const byName = a.name.toLowerCase().localeCompare(b.name.toLowerCase());
      return byName !== 0 ? byName : a.value.localeCompare(b.value);
    });
  }
  return list;
}

function buildHeadersSectionText(
  detail: SessionDetail,
  opts: DiffNormalizationOptions
): string {
  const { summary } = detail;
  const httpVer = summary.protocol.includes("2") ? "HTTP/2" : "HTTP/1.1";
  const reqHeaders = normalizeHeadersForDiff(detail.requestHeaders, opts);
  const respHeaders = normalizeHeadersForDiff(detail.responseHeaders, opts);

  const lines: string[] = [
    `${summary.method} ${summary.path || "/"} ${httpVer}`,
    `Host: ${summary.host}`,
  ];
  for (const h of reqHeaders) {
    if (h.name.toLowerCase() === "host") continue;
    lines.push(`${h.name}: ${h.value}`);
  }

  lines.push("");
  lines.push(
    `${httpVer} ${summary.status} ${statusReasonPhrase(summary.status)}`
  );
  for (const h of respHeaders) {
    lines.push(`${h.name}: ${h.value}`);
  }
  return lines.join("\n");
}

function buildCookiesAndAuthText(
  detail: SessionDetail,
  opts: DiffNormalizationOptions
): string {
  const reqCookies = parseCookies(detail.requestHeaders, false);
  const respCookies = parseCookies(detail.responseHeaders, true);

  if (opts.sortKeysAndHeaders) {
    reqCookies.sort((a, b) => a.name.localeCompare(b.name));
    respCookies.sort((a, b) => a.name.localeCompare(b.name));
  }

  const lines: string[] = ["[Request Cookies]"];
  if (reqCookies.length === 0) {
    lines.push("; (none)");
  } else {
    for (const c of reqCookies) {
      lines.push(`${c.name} = ${c.value}`);
    }
  }

  lines.push("");
  lines.push("[Response Set-Cookie]");
  if (respCookies.length === 0) {
    lines.push("; (none)");
  } else {
    for (const c of respCookies) {
      lines.push(`${c.name} = ${c.value}  ; ${c.attributes}`);
    }
  }

  // Extract Auth & WWW-Authenticate headers + decoded JWT claims for 401/403 debugging
  const authHeaders = detail.requestHeaders.filter((h) => {
    const n = h.name.toLowerCase();
    return (
      n === "authorization" ||
      n === "proxy-authorization" ||
      n === "x-api-key" ||
      n === "x-csrf-token"
    );
  });
  const challengeHeaders = detail.responseHeaders.filter(
    (h) => h.name.toLowerCase() === "www-authenticate"
  );

  lines.push("");
  lines.push("[Authorization & Token Claims]");
  if (authHeaders.length === 0 && challengeHeaders.length === 0) {
    lines.push("; (no Authorization or WWW-Authenticate headers)");
  } else {
    for (const h of authHeaders) {
      lines.push(`${h.name} = ${h.value}`);
      if (h.value.toLowerCase().startsWith("bearer ")) {
        const rawToken = h.value.slice(7).trim();
        const jwt = inspectJwt(rawToken);
        if (jwt.validFormat) {
          lines.push(
            `jwt.status = ${jwt.status.toUpperCase()} (${jwt.statusHeadline})`
          );
          if (jwt.headerJson) {
            lines.push("jwt.header = " + jwt.headerJson.replace(/\n/g, "\n  "));
          }
          if (jwt.claimsJson) {
            lines.push(
              "jwt.payload = " + jwt.claimsJson.replace(/\n/g, "\n  ")
            );
          }
        }
      }
    }
    for (const h of challengeHeaders) {
      lines.push(`${h.name} = ${h.value}`);
    }
  }

  return lines.join("\n");
}

function buildRequestPayloadSection(
  detail: SessionDetail,
  opts: DiffNormalizationOptions
): { text: string; isJson: boolean; isXml: boolean; isOffloaded: boolean } {
  const reqCt =
    detail.requestHeaders.find((h) => h.name.toLowerCase() === "content-type")
      ?.value ?? "";
  const queryParams = parseQueryParams(detail.summary.url);
  if (opts.sortKeysAndHeaders) {
    queryParams.sort((a, b) => a.name.localeCompare(b.name));
  }

  const formattedBody = formatBodyForDiff(
    detail.requestBodyText,
    detail.requestBodyBase64,
    reqCt,
    opts.sortKeysAndHeaders,
    Boolean(detail.requestBodyOffloaded),
    detail.summary.requestSize ?? 0
  );

  // If pure JSON body and no query parameters, keep pure valid JSON for Monaco JSON grammar
  if (formattedBody.isJson && queryParams.length === 0) {
    return formattedBody;
  }

  if (formattedBody.isJson && queryParams.length > 0) {
    // Embed query params + body in a single valid JSON envelope for clean syntax-highlighted diffing
    try {
      const queryObj: Record<string, string | string[]> = {};
      for (const qp of queryParams) {
        if (qp.name in queryObj) {
          const prev = queryObj[qp.name];
          queryObj[qp.name] = Array.isArray(prev)
            ? [...prev, qp.value]
            : [prev, qp.value];
        } else {
          queryObj[qp.name] = qp.value;
        }
      }
      const parsedBody: unknown = JSON.parse(formattedBody.text);
      return {
        text: JSON.stringify(
          {
            _endpoint: `${detail.summary.method} ${detail.summary.path.split("?")[0]}`,
            _queryParams: queryObj,
            body: parsedBody,
          },
          null,
          2
        ),
        isJson: true,
        isXml: false,
        isOffloaded: false,
      };
    } catch {
      // fall through
    }
  }

  const parts: string[] = [];
  if (queryParams.length > 0) {
    parts.push("[Query Parameters]");
    for (const qp of queryParams) {
      parts.push(`${qp.name} = ${qp.value}`);
    }
  }

  if (formattedBody.text) {
    if (parts.length > 0) parts.push("", "[Request Body]");
    parts.push(formattedBody.text);
  } else if (parts.length === 0) {
    parts.push(
      `// Empty request payload (${detail.summary.method} ${detail.summary.path})`
    );
  }

  return {
    text: parts.join("\n"),
    isJson: false,
    isXml: formattedBody.isXml,
    isOffloaded: formattedBody.isOffloaded,
  };
}

function buildResponsePayloadSection(
  detail: SessionDetail,
  opts: DiffNormalizationOptions
): { text: string; isJson: boolean; isXml: boolean; isOffloaded: boolean } {
  const formatted = formatBodyForDiff(
    detail.responseBodyText,
    detail.responseBodyBase64,
    detail.summary.contentType,
    opts.sortKeysAndHeaders,
    Boolean(detail.bodyOffloaded),
    detail.summary.bodySize
  );

  if (!formatted.text) {
    return {
      text: `// Empty response body (HTTP ${detail.summary.status} ${statusReasonPhrase(detail.summary.status)})`,
      isJson: false,
      isXml: false,
      isOffloaded: false,
    };
  }

  return formatted;
}

function buildFullExchangeText(
  detail: SessionDetail,
  opts: DiffNormalizationOptions
): { text: string; reqOffloaded: boolean; respOffloaded: boolean } {
  const { summary } = detail;
  const httpVer = summary.protocol.includes("2") ? "HTTP/2" : "HTTP/1.1";
  const reqHeaders = normalizeHeadersForDiff(detail.requestHeaders, opts);
  const respHeaders = normalizeHeadersForDiff(detail.responseHeaders, opts);
  const reqCt =
    detail.requestHeaders.find((h) => h.name.toLowerCase() === "content-type")
      ?.value ?? "";
  const reqBody = formatBodyForDiff(
    detail.requestBodyText,
    detail.requestBodyBase64,
    reqCt,
    opts.sortKeysAndHeaders,
    Boolean(detail.requestBodyOffloaded),
    detail.summary.requestSize ?? 0
  );
  const respBody = formatBodyForDiff(
    detail.responseBodyText,
    detail.responseBodyBase64,
    summary.contentType,
    opts.sortKeysAndHeaders,
    Boolean(detail.bodyOffloaded),
    detail.summary.bodySize
  );

  const lines: string[] = [];
  if (summary.comment) {
    lines.push(`# Comment: ${summary.comment}`);
  }
  lines.push(`${summary.method} ${summary.path || "/"} ${httpVer}`);
  lines.push(`Host: ${summary.host}`);
  for (const h of reqHeaders) {
    if (h.name.toLowerCase() === "host") continue;
    lines.push(`${h.name}: ${h.value}`);
  }
  lines.push("");
  lines.push(reqBody.text || "(empty request body)");
  lines.push("");
  lines.push(
    "================================================================================"
  );
  lines.push(
    `${httpVer} ${summary.status} ${statusReasonPhrase(summary.status)}`
  );
  for (const h of respHeaders) {
    lines.push(`${h.name}: ${h.value}`);
  }
  lines.push("");
  lines.push(respBody.text || "(empty response body)");

  return {
    text: lines.join("\n"),
    reqOffloaded: reqBody.isOffloaded,
    respOffloaded: respBody.isOffloaded,
  };
}

export function buildSessionDiffBundle(
  left: SessionDetail,
  right: SessionDetail,
  opts: DiffNormalizationOptions
): SessionDiffBundle {
  const fullLeft = buildFullExchangeText(left, opts);
  const fullRight = buildFullExchangeText(right, opts);

  const hdrLeft = buildHeadersSectionText(left, opts);
  const hdrRight = buildHeadersSectionText(right, opts);

  const cookieLeft = buildCookiesAndAuthText(left, opts);
  const cookieRight = buildCookiesAndAuthText(right, opts);

  const reqLeft = buildRequestPayloadSection(left, opts);
  const reqRight = buildRequestPayloadSection(right, opts);
  const reqLang =
    reqLeft.isJson && reqRight.isJson
      ? "json"
      : reqLeft.isXml && reqRight.isXml
        ? "xml"
        : "ini";

  const respLeft = buildResponsePayloadSection(left, opts);
  const respRight = buildResponsePayloadSection(right, opts);
  const respLang =
    respLeft.isJson && respRight.isJson
      ? "json"
      : respLeft.isXml && respRight.isXml
        ? "xml"
        : "plaintext";

  const fullOffloadedSides: DiffOffloadedSides | undefined =
    fullLeft.reqOffloaded ||
    fullRight.reqOffloaded ||
    fullLeft.respOffloaded ||
    fullRight.respOffloaded
      ? {
          leftRequest: fullLeft.reqOffloaded,
          rightRequest: fullRight.reqOffloaded,
          leftResponse: fullLeft.respOffloaded,
          rightResponse: fullRight.respOffloaded,
        }
      : undefined;

  const reqOffloadedSides: DiffOffloadedSides | undefined =
    reqLeft.isOffloaded || reqRight.isOffloaded
      ? {
          leftRequest: reqLeft.isOffloaded,
          rightRequest: reqRight.isOffloaded,
        }
      : undefined;

  const respOffloadedSides: DiffOffloadedSides | undefined =
    respLeft.isOffloaded || respRight.isOffloaded
      ? {
          leftResponse: respLeft.isOffloaded,
          rightResponse: respRight.isOffloaded,
        }
      : undefined;

  return {
    full: {
      original: fullLeft.text,
      modified: fullRight.text,
      language: "http",
      hasDiff: fullLeft.text !== fullRight.text || Boolean(fullOffloadedSides),
      offloadedSides: fullOffloadedSides,
    },
    headers: {
      original: hdrLeft,
      modified: hdrRight,
      language: "http",
      hasDiff: hdrLeft !== hdrRight,
    },
    cookies: {
      original: cookieLeft,
      modified: cookieRight,
      language: "ini",
      hasDiff: cookieLeft !== cookieRight,
    },
    request: {
      original: reqLeft.text,
      modified: reqRight.text,
      language: reqLang,
      hasDiff: reqLeft.text !== reqRight.text || Boolean(reqOffloadedSides),
      offloadedSides: reqOffloadedSides,
    },
    response: {
      original: respLeft.text,
      modified: respRight.text,
      language: respLang,
      hasDiff: respLeft.text !== respRight.text || Boolean(respOffloadedSides),
      offloadedSides: respOffloadedSides,
    },
  };
}
