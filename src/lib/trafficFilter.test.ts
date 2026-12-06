import React from "react";
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionSummary } from "../types/proxy";

const { evaluateSpy } = vi.hoisted(() => ({
  evaluateSpy: vi.fn<
    (...args: Parameters<typeof import("./filterEngine").evaluateSessionAgainstFilters>) => boolean
  >(),
}));

vi.mock("./filterEngine", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./filterEngine")>();
  evaluateSpy.mockImplementation(actual.evaluateSessionAgainstFilters);
  return {
    ...actual,
    evaluateSessionAgainstFilters: evaluateSpy,
  };
});

import {
  DEFAULT_BACKEND_FILTER_CONFIG,
  DEFAULT_HOST_LIST_FILTER_CONFIG,
  DEFAULT_NOISE_THRESHOLDS,
} from "./filterEngine";
import { useFilteredSessions } from "../hooks/useProxySessions";
import { useFilterStore } from "../stores/filterStore";
import { useProxyStore } from "../stores/proxyStore";
import { useTrafficTelemetryStore } from "../stores/trafficTelemetryStore";
import {
  computeDetectedProcesses,
  computeRegexError,
  getFilteredSessionsCached,
  getFilteredSessionsSnapshot,
  resetFilteredSessionsCache,
} from "./trafficFilter";

function makeSession(id: number): SessionSummary {
  return {
    id,
    status: id % 2 === 0 ? 200 : 404,
    protocol: "HTTPS/2",
    scheme: "https",
    method: "GET",
    host: "api.example.com",
    path: `/v1/items/${id}`,
    url: `https://api.example.com/v1/items/${id}`,
    contentType: "application/json",
    bodySize: 256,
    durationMs: 12,
    timestamp: "2026-12-01T10:00:00.000Z",
    isMocked: false,
  };
}

describe("Stage 52 [PERF-02] shared O(N) filtering cache across store, hooks, and modals", () => {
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
    evaluateSpy.mockClear();
  });

  afterEach(() => {
    cleanup();
  });

  it("evaluates sessions in a single O(N) pass shared by trafficTelemetryStore, snapshots, and multiple useFilteredSessions consumers", () => {
    const ConsumerA: React.FC = () => {
      const { filteredSessions } = useFilteredSessions();
      return React.createElement("div", { "data-testid": "count-a" }, String(filteredSessions.length));
    };
    const ConsumerB: React.FC = () => {
      const { filteredSessions } = useFilteredSessions();
      return React.createElement("div", { "data-testid": "count-b" }, String(filteredSessions.length));
    };

    const { getByTestId } = render(
      React.createElement(
        React.Fragment,
        null,
        React.createElement(ConsumerA),
        React.createElement(ConsumerB)
      )
    );

    evaluateSpy.mockClear();

    const batch = Array.from({ length: 50 }, (_, i) => makeSession(i + 1));
    act(() => {
      useProxyStore.getState().mergeSessionBatch(batch, 10_000);
    });

    const snap = getFilteredSessionsSnapshot();
    const telemetryCount = useTrafficTelemetryStore.getState().filteredCount;

    expect(snap).toHaveLength(50);
    expect(telemetryCount).toBe(50);
    expect(getByTestId("count-a").textContent).toBe("50");
    expect(getByTestId("count-b").textContent).toBe("50");
    // Only 1 O(N) pass (50 evaluations) across telemetry store + snapshot + 2 React hooks
    expect(evaluateSpy).toHaveBeenCalledTimes(50);

    evaluateSpy.mockClear();

    act(() => {
      useFilterStore.getState().setFilterQuery("404");
    });

    expect(useTrafficTelemetryStore.getState().filteredCount).toBe(25);
    expect(getByTestId("count-a").textContent).toBe("25");
    expect(getByTestId("count-b").textContent).toBe("25");
    // Only 1 O(N) pass on filter change as well
    expect(evaluateSpy).toHaveBeenCalledTimes(50);
  });
});

describe("trafficFilter unit helpers, quick categories & process extraction", () => {
  function makeCustomSession(
    id: number,
    overrides: Partial<SessionSummary> = {}
  ): SessionSummary {
    return {
      ...makeSession(id),
      status: 200,
      host: "cdn.example.test",
      path: `/asset/${id}`,
      url: `https://cdn.example.test/asset/${id}`,
      contentType: "text/plain",
      ...overrides,
    };
  }

  const baseParams = {
    filterQuery: "",
    useRegex: false,
    quickCategory: "all" as const,
    matrixEnabled: false,
    filterRules: [],
    thresholds: { ...DEFAULT_NOISE_THRESHOLDS },
    hostListFilter: { ...DEFAULT_HOST_LIST_FILTER_CONFIG },
  };

  beforeEach(() => {
    resetFilteredSessionsCache();
  });

  it("validates regex strings via computeRegexError", () => {
    expect(computeRegexError("[unclosed", false)).toBeNull();
    expect(computeRegexError("   ", true)).toBeNull();
    expect(computeRegexError("^/v1/items/\\d+$", true)).toBeNull();
    expect(computeRegexError("[unclosed", true)).not.toBeNull();
  });

  it("filters accurately across all quick categories and keeps in-flight rows appropriately", () => {
    const corpus: SessionSummary[] = [
      makeCustomSession(1, { contentType: "application/json", path: "/api/users" }),
      makeCustomSession(2, { contentType: "image/png", path: "/logo.png" }),
      makeCustomSession(3, { status: 500, contentType: "text/plain" }),
      makeCustomSession(4, {
        status: 101,
        protocol: "WSS",
        scheme: "wss",
        contentType: "websocket",
      }),
      makeCustomSession(5, {
        contentType: "text/event-stream",
        path: "/events",
      }),
      makeCustomSession(6, { isMocked: true, contentType: "text/plain" }),
      makeCustomSession(7, {
        markedColor: "amber",
        contentType: "text/html",
      }),
      makeCustomSession(8, {
        status: 0,
        error: undefined,
        breakpointPaused: null,
        tlsBypassed: false,
      }),
    ];

    expect(
      getFilteredSessionsCached(corpus, { ...baseParams, quickCategory: "all" })
        .filteredSessions
    ).toHaveLength(8);

    expect(
      getFilteredSessionsCached(corpus, { ...baseParams, quickCategory: "json" })
        .filteredSessions.map((s) => s.id)
    ).toEqual([1, 8]);

    expect(
      getFilteredSessionsCached(corpus, { ...baseParams, quickCategory: "images" })
        .filteredSessions.map((s) => s.id)
    ).toEqual([2, 8]);

    expect(
      getFilteredSessionsCached(corpus, { ...baseParams, quickCategory: "errors" })
        .filteredSessions.map((s) => s.id)
    ).toEqual([3, 8]);

    expect(
      getFilteredSessionsCached(corpus, { ...baseParams, quickCategory: "ws" })
        .filteredSessions.map((s) => s.id)
    ).toEqual([4]);

    expect(
      getFilteredSessionsCached(corpus, { ...baseParams, quickCategory: "sse" })
        .filteredSessions.map((s) => s.id)
    ).toEqual([5, 8]);

    expect(
      getFilteredSessionsCached(corpus, { ...baseParams, quickCategory: "mocked" })
        .filteredSessions.map((s) => s.id)
    ).toEqual([6, 8]);

    expect(
      getFilteredSessionsCached(corpus, { ...baseParams, quickCategory: "marked" })
        .filteredSessions.map((s) => s.id)
    ).toEqual([7]);
  });

  it("supports plain text and regex queries, memoization cache hits, and process extraction", () => {
    const corpus: SessionSummary[] = [
      makeCustomSession(1, {
        method: "POST",
        host: "orders.internal",
        path: "/checkout",
        url: "https://orders.internal/checkout",
        comment: "priority customer",
        processName: "chrome.exe",
        processPid: 100,
      }),
      makeCustomSession(2, {
        method: "GET",
        host: "cdn.static.test",
        path: "/bundle.js",
        url: "https://cdn.static.test/bundle.js",
        contentType: "application/javascript",
        processName: "node.exe",
        processPid: 200,
      }),
      makeCustomSession(3, {
        host: "dup.internal",
        url: "https://dup.internal/",
        processName: "chrome.exe",
        processPid: 100,
      }),
      makeCustomSession(4, {
        host: "empty.proc",
        url: "https://empty.proc/",
        processName: "",
      }),
    ];

    const byComment = getFilteredSessionsCached(corpus, {
      ...baseParams,
      filterQuery: "priority customer",
    });
    expect(byComment.filteredSessions.map((s) => s.id)).toEqual([1]);

    const cacheHit = getFilteredSessionsCached(corpus, {
      ...baseParams,
      filterQuery: "priority customer",
    });
    expect(cacheHit.filteredSessions).toBe(byComment.filteredSessions);

    const byRegex = getFilteredSessionsCached(corpus, {
      ...baseParams,
      filterQuery: "^https://orders\\.internal/",
      useRegex: true,
    });
    expect(byRegex.regexError).toBeNull();
    expect(byRegex.filteredSessions.map((s) => s.id)).toEqual([1]);

    const invalidRegex = getFilteredSessionsCached(corpus, {
      ...baseParams,
      filterQuery: "(broken",
      useRegex: true,
    });
    expect(invalidRegex.regexError).not.toBeNull();
    expect(invalidRegex.filteredSessions).toHaveLength(4);

    expect(computeDetectedProcesses(corpus)).toEqual([
      { name: "chrome.exe", pid: 100, count: 2 },
      { name: "node.exe", pid: 200, count: 1 },
    ]);
  });
});
