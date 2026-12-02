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
