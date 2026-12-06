import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_AUTORESPONDER_RULES, DEFAULT_PYTHON_SCRIPT_CODE } from "../lib/appDefaults";
import { SETTINGS_APPLIED_EVENT } from "../types/settings";
import { SETTINGS_STORAGE_KEYS } from "../lib/settings/schema";
import { useProxyStore } from "../stores/proxyStore";

const { mockState, mockProxyBridge, mockDefaultBpConfig, resetMockBridgeState } =
  await vi.hoisted(async () => {
    const { DEFAULT_BREAKPOINT_CONFIG } = await import("../types/proxy");
    const { createStatefulMockProxyBridge } = await import(
      "../test/mockProxyBridge"
    );
    const env = createStatefulMockProxyBridge();
    return {
      mockState: env.state,
      mockProxyBridge: env.bridge,
      mockDefaultBpConfig: structuredClone(DEFAULT_BREAKPOINT_CONFIG),
      resetMockBridgeState: env.reset,
    };
  });

vi.mock("../lib/monaco", () => ({
  FLUX_MONACO_THEME: "fluxproxy-active",
  getMonacoThemeName: () => "fluxproxy-active",
  syncMonacoTheme: vi.fn(),
}));

vi.mock("../lib/tauriBridge", () => ({
  DEFAULT_BREAKPOINT_CONFIG: mockDefaultBpConfig,
  isTauriRuntime: () => false,
  proxyBridge: mockProxyBridge,
}));

import { createDefaultSettingsProfile } from "../lib/settings/schema";
import { useAutomationSync } from "./useAutomationSync";

describe("useAutomationSync", () => {
  const showToast = vi.fn();
  const setActiveSection = vi.fn();

  beforeEach(() => {
    window.localStorage.clear();
    resetMockBridgeState();
    mockState.autoRespRules = structuredClone(DEFAULT_AUTORESPONDER_RULES);
    mockState.autoRespEnabled = true;
    showToast.mockReset();
    setActiveSection.mockReset();
    useProxyStore.setState({
      autoResponderEnabled: false,
      rules: [],
      scriptCode: "",
      scriptEnabled: false,
      scriptActivePresetId: null,
      scriptConsoleLogs: [],
      isApplyingScript: false,
      pythonRunnerStatus: null,
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("hydrates AutoResponder and Python runner state from backend when localStorage is empty and streams script logs", async () => {
    let capturedLogCb: ((entry: { id: number; level: "info" | "warn" | "error"; hook: string; sessionId: number | null; message: string; timestamp: string }) => void) | null =
      null;
    const unlistenSpy = vi.fn();
    mockProxyBridge.subscribeScriptConsoleLogs.mockImplementation(async (cb) => {
      capturedLogCb = cb;
      return unlistenSpy;
    });

    const { unmount } = renderHook(() =>
      useAutomationSync({ showToast, setActiveSection })
    );

    await waitFor(() => {
      expect(mockProxyBridge.listRules).toHaveBeenCalledTimes(1);
      expect(useProxyStore.getState().autoResponderEnabled).toBe(true);
      expect(useProxyStore.getState().rules).toHaveLength(
        DEFAULT_AUTORESPONDER_RULES.length
      );
      expect(useProxyStore.getState().scriptCode).toBe(DEFAULT_PYTHON_SCRIPT_CODE);
      expect(useProxyStore.getState().pythonRunnerStatus).not.toBeNull();
    });

    act(() => {
      for (let i = 1; i <= 505; i += 1) {
        capturedLogCb?.({
          id: i,
          level: "info",
          hook: "on_request",
          sessionId: i,
          message: `log-${i}`,
          timestamp: "2026-12-06T12:00:00.000Z",
        });
      }
    });

    const logs = useProxyStore.getState().scriptConsoleLogs;
    expect(logs).toHaveLength(500);
    expect(logs[0].id).toBe(6);
    expect(logs[499].id).toBe(505);

    unmount();
    expect(unlistenSpy).toHaveBeenCalledTimes(1);
  });

  it("restores persisted localStorage settings and resyncs on SETTINGS_APPLIED_EVENT", async () => {
    window.localStorage.setItem(
      SETTINGS_STORAGE_KEYS.autoResponder,
      JSON.stringify({
        enabled: false,
        rules: [
          {
            id: "ls-rule-1",
            enabled: true,
            name: "From LS",
            matchTarget: "urlContains",
            pattern: "/ls",
            methodFilter: null,
            headerName: null,
            action: "mockResponse",
            statusCode: 201,
            latencyMs: 0,
            responseHeaders: [],
            responseBody: "ok",
          },
        ],
      })
    );
    window.localStorage.setItem(
      SETTINGS_STORAGE_KEYS.pythonScript,
      JSON.stringify({
        enabled: true,
        code: "def on_request(flow):\n    pass\n",
        activePresetId: "custom-ls",
      })
    );

    renderHook(() => useAutomationSync({ showToast, setActiveSection }));

    await waitFor(() => {
      expect(mockProxyBridge.setAutoResponderConfig).toHaveBeenCalledWith(
        false,
        expect.arrayContaining([expect.objectContaining({ id: "ls-rule-1" })])
      );
      expect(mockProxyBridge.setPythonScript).toHaveBeenCalledWith(
        "def on_request(flow):\n    pass\n",
        true
      );
      expect(useProxyStore.getState().scriptActivePresetId).toBe("custom-ls");
    });

    const profile = createDefaultSettingsProfile();
    profile.autoResponder.enabled = true;
    profile.autoResponder.rules = [
      {
        id: "prof-rule-1",
        enabled: true,
        name: "Profile Rule",
        matchTarget: "urlContains",
        pattern: "/profile",
        methodFilter: null,
        headerName: null,
        action: "mockResponse",
        statusCode: 202,
        latencyMs: 10,
        responseHeaders: [],
        responseBody: "profile",
      },
    ];
    profile.scripting = {
      enabled: false,
      code: "def on_response(flow):\n    pass\n",
      activePresetId: null,
    };

    mockProxyBridge.getPythonRunnerStatus.mockClear();

    act(() => {
      window.dispatchEvent(
        new CustomEvent(SETTINGS_APPLIED_EVENT, { detail: profile })
      );
    });

    await waitFor(() => {
      expect(useProxyStore.getState().autoResponderEnabled).toBe(true);
      expect(useProxyStore.getState().rules.map((r) => r.id)).toEqual([
        "prof-rule-1",
      ]);
      expect(useProxyStore.getState().scriptCode).toBe(
        "def on_response(flow):\n    pass\n"
      );
      expect(mockProxyBridge.getPythonRunnerStatus).toHaveBeenCalledTimes(1);
    });
  });

  it("handles toggle, apply, preset selection, rule creation, and error toasts", async () => {
    const { result } = renderHook(() =>
      useAutomationSync({ showToast, setActiveSection })
    );

    await waitFor(() => {
      expect(mockProxyBridge.listRules).toHaveBeenCalled();
    });

    await act(async () => {
      await result.current.handleSetAutoResponderEnabled(false);
    });
    expect(useProxyStore.getState().autoResponderEnabled).toBe(false);
    expect(showToast).toHaveBeenLastCalledWith(
      "⏸ AutoResponder отключён глобально"
    );

    mockProxyBridge.setAutoResponderEnabled.mockRejectedValueOnce(
      new Error("ipc down")
    );
    await act(async () => {
      await result.current.handleSetAutoResponderEnabled(true);
    });
    expect(showToast).toHaveBeenLastCalledWith(
      "⚠️ Не удалось переключить AutoResponder: ipc down"
    );

    act(() => {
      result.current.handleSelectPythonPreset({
        id: "hmac-test",
        name: "HMAC Signer",
        badge: "AUTH",
        description: "Test preset",
        hooks: ["on_request"],
        code: "# hmac",
      });
    });
    expect(useProxyStore.getState().scriptCode).toBe("# hmac");
    expect(useProxyStore.getState().scriptActivePresetId).toBe("hmac-test");

    await act(async () => {
      await result.current.handleTogglePythonScript(true);
    });
    expect(mockProxyBridge.setPythonScript).toHaveBeenCalledWith("# hmac", true);

    mockProxyBridge.setPythonScript.mockResolvedValueOnce({
      ...mockState.pythonStatus,
      enabled: false,
      code: "bad(",
      isSimulator: false,
      lastError: "SyntaxError on line 1",
    });
    await act(async () => {
      await result.current.handleApplyPythonScript("bad(", true);
    });
    expect(useProxyStore.getState().isApplyingScript).toBe(false);
    expect(showToast).toHaveBeenLastCalledWith(
      "⚠️ Ошибка в Python-скрипте — см. консоль скрипта"
    );

    mockProxyBridge.getSessionDetail.mockResolvedValueOnce({
      summary: {
        id: 77,
        status: 200,
        protocol: "HTTPS/2",
        scheme: "https",
        method: "POST",
        host: "api.example.test",
        path: "/v1/orders?dryRun=1",
        url: "https://api.example.test/v1/orders?dryRun=1",
        contentType: "application/json",
        bodySize: 16,
        durationMs: 25,
        timestamp: "2026-12-06T12:00:00.000Z",
        isMocked: false,
      },
      requestHeaders: [],
      responseHeaders: [{ name: "Content-Type", value: "application/json" }],
      requestBodyBase64: "",
      responseBodyBase64: "",
      requestBodyText: null,
      responseBodyText: '{"created":true}',
      clientAddr: "127.0.0.1:50000",
      websocketFrames: [],
    });

    await act(async () => {
      await result.current.handleCreateRuleFromSession({
        id: 77,
        status: 200,
        protocol: "HTTPS/2",
        scheme: "https",
        method: "POST",
        host: "api.example.test",
        path: "/v1/orders?dryRun=1",
        url: "https://api.example.test/v1/orders?dryRun=1",
        contentType: "application/json",
        bodySize: 16,
        durationMs: 25,
        timestamp: "2026-12-06T12:00:00.000Z",
        isMocked: false,
      });
    });

    expect(mockProxyBridge.upsertRule).toHaveBeenCalledWith(
      expect.objectContaining({
        pattern: "/v1/orders",
        methodFilter: "POST",
        statusCode: 200,
        responseBody: '{"created":true}',
      })
    );
    expect(setActiveSection).toHaveBeenCalledWith("rules");
  });
});
