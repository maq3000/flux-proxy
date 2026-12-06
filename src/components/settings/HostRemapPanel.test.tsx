import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HostRemapRule } from "../../types/proxy";

const { mockState, mockProxyBridge, mockDefaultBpConfig, resetMockEnv } =
  await vi.hoisted(async () => {
    const { DEFAULT_BREAKPOINT_CONFIG } = await import("../../types/proxy");
    const { createStatefulMockProxyBridge } = await import(
      "../../test/mockProxyBridge"
    );
    const env = createStatefulMockProxyBridge();
    return {
      mockState: env.state,
      mockProxyBridge: env.bridge,
      mockDefaultBpConfig: structuredClone(DEFAULT_BREAKPOINT_CONFIG),
      resetMockEnv: env.reset,
    };
  });

vi.mock("../../lib/tauriBridge", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/tauriBridge")>();
  return {
    ...actual,
    isTauriRuntime: () => false,
    DEFAULT_BREAKPOINT_CONFIG: mockDefaultBpConfig,
    proxyBridge: mockProxyBridge,
  };
});

import { HostRemapPanel } from "./HostRemapPanel";

describe("HostRemapPanel", () => {
  const onNotify = vi.fn();

  beforeEach(() => {
    resetMockEnv();
    mockState.hostRemapRules = [
      {
        id: "hr-1",
        enabled: true,
        sourcePattern: "api.prod.example.com",
        targetHost: "127.0.0.1",
        targetPort: 8443,
        preserveHostHeader: true,
        comment: "Local staging",
      },
    ];
    onNotify.mockReset();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("loads existing rules, validates inputs, and adds a new host remap rule", async () => {
    render(<HostRemapPanel onNotify={onNotify} />);

    await waitFor(() => {
      expect(mockProxyBridge.getHostRemapRules).toHaveBeenCalledTimes(1);
      expect(screen.getByText("api.prod.example.com")).toBeTruthy();
    });

    // Empty submit shows source validation error without IPC call
    fireEvent.click(screen.getByRole("button", { name: /Добавить правило/i }));
    expect(mockProxyBridge.updateHostRemapRules).not.toHaveBeenCalled();
    expect(
      screen.getByText(/Укажите исходный домен или wildcard-маску/i)
    ).toBeTruthy();

    fireEvent.change(
      screen.getByPlaceholderText("api.prod.example.com или *.staging.local"),
      { target: { value: "auth.prod.example.com" } }
    );
    fireEvent.change(
      screen.getByPlaceholderText("127.0.0.1 или localhost"),
      { target: { value: "localhost" } }
    );
    fireEvent.change(screen.getByPlaceholderText("Напр. 8443"), {
      target: { value: "9443" },
    });
    fireEvent.change(
      screen.getByPlaceholderText(
        "Напр. Локальный стенд Docker / staging backend"
      ),
      { target: { value: "Auth dev server" } }
    );

    fireEvent.click(screen.getByRole("button", { name: /Добавить правило/i }));

    await waitFor(() => {
      expect(mockProxyBridge.updateHostRemapRules).toHaveBeenCalledTimes(1);
    });

    const saved = mockProxyBridge.updateHostRemapRules.mock
      .calls[0][0] as HostRemapRule[];
    expect(saved).toHaveLength(2);
    expect(saved[1]).toMatchObject({
      sourcePattern: "auth.prod.example.com",
      targetHost: "localhost",
      targetPort: 9443,
      comment: "Auth dev server",
    });
  });

  it("toggles, edits, and deletes existing host remap rules", async () => {
    render(<HostRemapPanel onNotify={onNotify} />);

    await waitFor(() => {
      expect(
        screen.getByLabelText(
          "Переключить правило HOSTS для api.prod.example.com"
        )
      ).toBeTruthy();
    });

    // Toggle rule off
    fireEvent.click(
      screen.getByLabelText("Переключить правило HOSTS для api.prod.example.com")
    );
    await waitFor(() => {
      expect(mockProxyBridge.updateHostRemapRules).toHaveBeenCalledTimes(1);
    });
    expect(mockState.hostRemapRules[0].enabled).toBe(false);

    // Edit rule target port
    fireEvent.click(
      screen.getByLabelText("Редактировать правило api.prod.example.com")
    );
    fireEvent.change(screen.getByPlaceholderText("Напр. 8443"), {
      target: { value: "9000" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Сохранить правило/i }));

    await waitFor(() => {
      expect(mockProxyBridge.updateHostRemapRules).toHaveBeenCalledTimes(2);
    });
    expect(mockState.hostRemapRules[0].targetPort).toBe(9000);

    // Delete rule
    fireEvent.click(
      screen.getByLabelText("Удалить правило api.prod.example.com")
    );
    await waitFor(() => {
      expect(mockProxyBridge.updateHostRemapRules).toHaveBeenCalledTimes(3);
      expect(mockState.hostRemapRules).toHaveLength(0);
    });
  });
});
