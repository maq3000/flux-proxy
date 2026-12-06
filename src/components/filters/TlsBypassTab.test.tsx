import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_BACKEND_FILTER_CONFIG, DEFAULT_NOISE_THRESHOLDS } from "../../lib/filterEngine";
import type { SessionSummary } from "../../types/proxy";

const { mockBridgeEnv } = await vi.hoisted(async () => {
  const { createStatefulMockProxyBridge } = await import(
    "../../test/mockProxyBridge"
  );
  return { mockBridgeEnv: createStatefulMockProxyBridge() };
});

vi.mock("../../lib/tauriBridge", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/tauriBridge")>();
  return {
    ...actual,
    isTauriRuntime: () => false,
    proxyBridge: mockBridgeEnv.bridge,
  };
});

import {
  extractSessionDomainChipKey,
  SESSION_DOMAIN_CHIPS_REFRESH_MS,
  TlsBypassTab,
} from "./TlsBypassTab";

function makeSession(id: number, host: string): SessionSummary {
  return {
    id,
    status: 200,
    protocol: "HTTPS/2",
    scheme: "https",
    method: "GET",
    host,
    path: `/api/${id}`,
    url: `https://${host}/api/${id}`,
    contentType: "application/json",
    bodySize: 128,
    durationMs: 12,
    timestamp: "2026-12-01T10:00:00.000Z",
    isMocked: false,
  };
}

describe("Stage 52 [PERF-02] TlsBypassTab polling & incremental domain chips", () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
    vi.useRealTimers();
    mockBridgeEnv.reset();
  });

  it("extracts normalized domain keys cleanly for IPv4, host:port, and bracketed IPv6", () => {
    expect(extractSessionDomainChipKey("Api.Example.COM:443")).toBe(
      "api.example.com"
    );
    expect(extractSessionDomainChipKey("[::1]:8080")).toBe("::1");
    expect(extractSessionDomainChipKey("  ")).toBeNull();
  });

  it("polls getTlsRuleHitCounts on a stable 1500ms interval regardless of sessions.length bursts", async () => {
    vi.useFakeTimers();
    mockBridgeEnv.bridge.getTlsRuleHitCounts.mockResolvedValue({
      "ocsp-apple": 3,
    });

    const flushRef = { current: null };
    const initialSessions = [makeSession(1, "api.one.test")];
    const { rerender } = render(
      <TlsBypassTab
        isActive={true}
        sessions={initialSessions}
        thresholds={{ ...DEFAULT_NOISE_THRESHOLDS }}
        onThresholdsChange={vi.fn()}
        backendConfig={structuredClone(DEFAULT_BACKEND_FILTER_CONFIG)}
        onBackendConfigChange={vi.fn().mockResolvedValue(undefined)}
        flushPendingBulkRef={flushRef}
      />
    );

    await act(async () => {
      await Promise.resolve();
    });
    expect(mockBridgeEnv.bridge.getTlsRuleHitCounts).toHaveBeenCalledTimes(1);

    // Simulate 20 rapid live capture batches changing sessions.length
    let growing = initialSessions;
    for (let i = 2; i <= 21; i += 1) {
      growing = [...growing, makeSession(i, `api.host-${i}.test`)];
      rerender(
        <TlsBypassTab
          isActive={true}
          sessions={growing}
          thresholds={{ ...DEFAULT_NOISE_THRESHOLDS }}
          onThresholdsChange={vi.fn()}
          backendConfig={structuredClone(DEFAULT_BACKEND_FILTER_CONFIG)}
          onBackendConfigChange={vi.fn().mockResolvedValue(undefined)}
          flushPendingBulkRef={flushRef}
        />
      );
    }

    await act(async () => {
      await Promise.resolve();
    });
    // Must still only be 1 IPC call — NO storm!
    expect(mockBridgeEnv.bridge.getTlsRuleHitCounts).toHaveBeenCalledTimes(1);

    // Advances 1500ms -> 1 scheduled poll
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500);
    });
    expect(mockBridgeEnv.bridge.getTlsRuleHitCounts).toHaveBeenCalledTimes(2);

    // Advances another 1500ms -> 1 scheduled poll
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500);
    });
    expect(mockBridgeEnv.bridge.getTlsRuleHitCounts).toHaveBeenCalledTimes(3);

    // Inactive tab stops polling completely
    rerender(
      <TlsBypassTab
        isActive={false}
        sessions={growing}
        thresholds={{ ...DEFAULT_NOISE_THRESHOLDS }}
        onThresholdsChange={vi.fn()}
        backendConfig={structuredClone(DEFAULT_BACKEND_FILTER_CONFIG)}
        onBackendConfigChange={vi.fn().mockResolvedValue(undefined)}
        flushPendingBulkRef={flushRef}
      />
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4500);
    });
    expect(mockBridgeEnv.bridge.getTlsRuleHitCounts).toHaveBeenCalledTimes(3);
  });

  it("coalesces rapid 16ms session updates for sessionDomainChips with incremental updates", async () => {
    vi.useFakeTimers();
    const flushRef = { current: null };
    const initial = [
      makeSession(1, "alpha.example.com"),
      makeSession(2, "alpha.example.com"),
    ];

    const { rerender } = render(
      <TlsBypassTab
        isActive={true}
        sessions={initial}
        thresholds={{ ...DEFAULT_NOISE_THRESHOLDS }}
        onThresholdsChange={vi.fn()}
        backendConfig={structuredClone(DEFAULT_BACKEND_FILTER_CONFIG)}
        onBackendConfigChange={vi.fn().mockResolvedValue(undefined)}
        flushPendingBulkRef={flushRef}
      />
    );

    expect(screen.getByText("alpha.example.com")).toBeTruthy();
    expect(screen.queryByText("burst.example.com")).toBeNull();

    // Feed rapid 16ms session batches
    let batch = initial;
    for (let i = 3; i <= 7; i += 1) {
      batch = [...batch, makeSession(i, "burst.example.com")];
      rerender(
        <TlsBypassTab
          isActive={true}
          sessions={batch}
          thresholds={{ ...DEFAULT_NOISE_THRESHOLDS }}
          onThresholdsChange={vi.fn()}
          backendConfig={structuredClone(DEFAULT_BACKEND_FILTER_CONFIG)}
          onBackendConfigChange={vi.fn().mockResolvedValue(undefined)}
          flushPendingBulkRef={flushRef}
        />
      );
      await act(async () => {
        await vi.advanceTimersByTimeAsync(16);
      });
    }

    // Still coalesced prior to refresh window
    expect(screen.queryByText("burst.example.com")).toBeNull();

    // Flush the non-starving window
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SESSION_DOMAIN_CHIPS_REFRESH_MS);
    });
    expect(screen.getByText("burst.example.com")).toBeTruthy();
    expect(screen.getByText("(5)")).toBeTruthy();
  });

  it("switches TlsInterceptMode and adds/toggles Target Allowlist and TLS Bypass rules", async () => {
    const onBackendConfigChange = vi.fn().mockResolvedValue(undefined);
    const flushRef = { current: null };

    const { rerender } = render(
      <TlsBypassTab
        isActive={true}
        sessions={[]}
        thresholds={{ ...DEFAULT_NOISE_THRESHOLDS }}
        onThresholdsChange={vi.fn()}
        backendConfig={structuredClone(DEFAULT_BACKEND_FILTER_CONFIG)}
        onBackendConfigChange={onBackendConfigChange}
        flushPendingBulkRef={flushRef}
      />
    );

    // Switch to targetedOnly intercept mode
    fireEvent.click(
      screen.getByRole("button", { name: /Mode: Targeted Only \(Allowlist\)/i })
    );
    await waitFor(() => {
      expect(onBackendConfigChange).toHaveBeenCalledWith(
        expect.objectContaining({ tlsInterceptMode: "targetedOnly" })
      );
    });

    // Re-render in targetedOnly mode so Target Allowlist input controls appear
    const targetedCfg = {
      ...structuredClone(DEFAULT_BACKEND_FILTER_CONFIG),
      tlsInterceptMode: "targetedOnly" as const,
    };
    rerender(
      <TlsBypassTab
        isActive={true}
        sessions={[]}
        thresholds={{ ...DEFAULT_NOISE_THRESHOLDS }}
        onThresholdsChange={vi.fn()}
        backendConfig={targetedCfg}
        onBackendConfigChange={onBackendConfigChange}
        flushPendingBulkRef={flushRef}
      />
    );

    // Adding empty target host is ignored
    onBackendConfigChange.mockClear();
    fireEvent.click(
      screen.getByRole("button", { name: "Добавить целевой хост" })
    );
    expect(onBackendConfigChange).not.toHaveBeenCalled();

    // Add valid Target Allowlist rule
    fireEvent.change(
      screen.getByLabelText("Целевой хост или маска для Target Allowlist"),
      { target: { value: "api.target.local" } }
    );
    fireEvent.click(
      screen.getByRole("button", { name: "Добавить целевой хост" })
    );

    await waitFor(() => {
      expect(onBackendConfigChange).toHaveBeenCalledWith(
        expect.objectContaining({
          tlsTargetRules: expect.arrayContaining([
            expect.objectContaining({
              pattern: "api.target.local",
              enabled: true,
            }),
          ]),
        })
      );
    });

    // Switch back to interceptAll and add a TLS Bypass rule
    onBackendConfigChange.mockClear();
    fireEvent.click(
      screen.getByRole("button", {
        name: /Mode: Intercept All \(Except Bypass List\)/i,
      })
    );
    expect(onBackendConfigChange).toHaveBeenCalledWith(
      expect.objectContaining({ tlsInterceptMode: "interceptAll" })
    );

    rerender(
      <TlsBypassTab
        isActive={true}
        sessions={[]}
        thresholds={{ ...DEFAULT_NOISE_THRESHOLDS }}
        onThresholdsChange={vi.fn()}
        backendConfig={structuredClone(DEFAULT_BACKEND_FILTER_CONFIG)}
        onBackendConfigChange={onBackendConfigChange}
        flushPendingBulkRef={flushRef}
      />
    );

    onBackendConfigChange.mockClear();
    fireEvent.change(
      screen.getByLabelText("Домен или маска для TLS Bypass"),
      { target: { value: "*.pinning.example" } }
    );
    fireEvent.click(
      screen.getByRole("button", { name: "Добавить правило TLS Bypass" })
    );

    await waitFor(() => {
      expect(onBackendConfigChange).toHaveBeenCalledWith(
        expect.objectContaining({
          tlsBypassRules: expect.arrayContaining([
            expect.objectContaining({
              pattern: "*.pinning.example",
              enabled: true,
            }),
          ]),
        })
      );
    });
  });
});
