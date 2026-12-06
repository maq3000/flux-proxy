// @vitest-environment node
import { beforeEach, describe, expect, it } from "vitest";
import {
  DEFAULT_BACKEND_FILTER_CONFIG,
  DEFAULT_HOST_LIST_FILTER_CONFIG,
  DEFAULT_NOISE_THRESHOLDS,
} from "../lib/filterEngine";
import { resetFilteredSessionsCache } from "../lib/trafficFilter";
import { useFilterStore } from "./filterStore";
import { useProxyStore } from "./proxyStore";
import {
  syncTrafficTelemetry,
  useTrafficTelemetryStore,
} from "./trafficTelemetryStore";
import type { SessionSummary } from "../types/proxy";

function makeSession(
  id: number,
  overrides: Partial<SessionSummary> = {}
): SessionSummary {
  return {
    id,
    status: 200,
    protocol: "HTTPS/2",
    scheme: "https",
    method: "GET",
    host: "api.example.com",
    path: `/items/${id}`,
    url: `https://api.example.com/items/${id}`,
    contentType: "application/json",
    bodySize: 128,
    durationMs: 14,
    timestamp: "2026-12-06T10:00:00.000Z",
    isMocked: false,
    ...overrides,
  };
}

describe("trafficTelemetryStore (Node env)", () => {
  beforeEach(() => {
    resetFilteredSessionsCache();
    useProxyStore.setState({
      sessions: [],
      sessionIndexById: new Map(),
      markedSessionsCount: 0,
    });
    useFilterStore.setState({
      filterQuery: "",
      useRegex: false,
      quickCategory: "all",
      matrixEnabled: false,
      filterRules: [],
      thresholds: { ...DEFAULT_NOISE_THRESHOLDS },
      hostListFilter: { ...DEFAULT_HOST_LIST_FILTER_CONFIG },
      backendFilterConfig: structuredClone(DEFAULT_BACKEND_FILTER_CONFIG),
    });
    syncTrafficTelemetry();
  });

  it("initializes zeroes cleanly and reacts to proxyStore sessions updates", () => {
    expect(useTrafficTelemetryStore.getState()).toMatchObject({
      totalCount: 0,
      filteredCount: 0,
      hasSessions: false,
      hasFilteredSessions: false,
    });

    useProxyStore.getState().setSessions([
      makeSession(1, { status: 200 }),
      makeSession(2, { status: 500 }),
    ]);

    expect(useTrafficTelemetryStore.getState()).toMatchObject({
      totalCount: 2,
      filteredCount: 2,
      hasSessions: true,
      hasFilteredSessions: true,
    });
  });

  it("reacts to filterStore changes across quickCategory, search query, matrix, and host list", () => {
    useProxyStore.getState().setSessions([
      makeSession(1, { status: 200, host: "api.alpha.test" }),
      makeSession(2, { status: 503, host: "api.beta.test" }),
      makeSession(3, {
        status: 101,
        protocol: "WebSocket",
        scheme: "wss",
        host: "ws.alpha.test",
      }),
    ]);

    useFilterStore.getState().setQuickCategory("errors");
    expect(useTrafficTelemetryStore.getState()).toMatchObject({
      totalCount: 3,
      filteredCount: 1,
      hasSessions: true,
      hasFilteredSessions: true,
    });

    useFilterStore.getState().setQuickCategory("all");
    useFilterStore.getState().setFilterQuery("no-matching-host-anywhere");
    expect(useTrafficTelemetryStore.getState()).toMatchObject({
      totalCount: 3,
      filteredCount: 0,
      hasSessions: true,
      hasFilteredSessions: false,
    });

    useFilterStore.getState().setFilterQuery("");
    useFilterStore.getState().setHostListFilter({
      enabled: true,
      mode: "whitelist",
      rawText: "*.alpha.test",
      applyToTlsPassthrough: true,
    });
    expect(useTrafficTelemetryStore.getState()).toMatchObject({
      totalCount: 3,
      filteredCount: 2,
      hasSessions: true,
      hasFilteredSessions: true,
    });
  });

  it("keeps referential identity when counts and boolean flags do not change", () => {
    useProxyStore.getState().setSessions([
      makeSession(1, { status: 200, host: "one.test" }),
      makeSession(2, { status: 200, host: "two.test" }),
    ]);
    const beforeRef = useTrafficTelemetryStore.getState();

    // Update to a new session list with same totalCount=2 and filteredCount=2
    useProxyStore.getState().setSessions([
      makeSession(10, { status: 201, host: "three.test" }),
      makeSession(20, { status: 204, host: "four.test" }),
    ]);
    const afterRef = useTrafficTelemetryStore.getState();

    expect(afterRef).toBe(beforeRef);
  });
});
