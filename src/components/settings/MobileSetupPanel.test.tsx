import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDefaultMockStatus } from "../../test/mockProxyBridge";

const { mockProxyBridge, mockDefaultBpConfig, resetMockEnv } =
  await vi.hoisted(async () => {
    const { DEFAULT_BREAKPOINT_CONFIG } = await import("../../types/proxy");
    const { createStatefulMockProxyBridge } = await import(
      "../../test/mockProxyBridge"
    );
    const env = createStatefulMockProxyBridge();
    return {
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

import { MobileSetupPanel } from "./MobileSetupPanel";

describe("MobileSetupPanel", () => {
  const onUpdateLanClientAllowlist = vi.fn().mockResolvedValue(undefined);
  const onSetAllowRemote = vi.fn().mockResolvedValue(undefined);
  const onToggleProxy = vi.fn().mockResolvedValue(undefined);
  const onNotify = vi.fn();

  beforeEach(() => {
    resetMockEnv();
    mockProxyBridge.getNetworkInterfaces.mockResolvedValue([
      {
        name: "Wi-Fi",
        ip: "192.168.1.45",
        kind: "wifi",
        isPrimary: true,
      },
      {
        name: "Ethernet",
        ip: "10.0.0.24",
        kind: "ethernet",
        isPrimary: false,
      },
    ]);
    onUpdateLanClientAllowlist.mockReset().mockResolvedValue(undefined);
    onSetAllowRemote.mockReset().mockResolvedValue(undefined);
    onToggleProxy.mockReset().mockResolvedValue(undefined);
    onNotify.mockReset();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("loads LAN interfaces, validates/updates LAN client allowlist, and toggles remote access", async () => {
    render(
      <MobileSetupPanel
        status={createDefaultMockStatus()}
        lanClientAllowlist={["192.168.1.10"]}
        onUpdateLanClientAllowlist={onUpdateLanClientAllowlist}
        onSetAllowRemote={onSetAllowRemote}
        onToggleProxy={onToggleProxy}
        onNotify={onNotify}
      />
    );

    await waitFor(() => {
      expect(mockProxyBridge.getNetworkInterfaces).toHaveBeenCalledTimes(1);
    });

    // Enable remote LAN listening
    const remoteBtn = screen.getByRole("button", {
      name: "Включить 0.0.0.0",
    });
    fireEvent.click(remoteBtn);
    await waitFor(() => {
      expect(onSetAllowRemote).toHaveBeenCalledWith(true);
    });

    // Invalid token shows validation error without invoking callback
    const allowlistInput = screen.getByPlaceholderText(
      "192.168.1.42 или 192.168.1.0/24 (через запятую)"
    );
    fireEvent.change(allowlistInput, { target: { value: "not-an-ip" } });
    fireEvent.click(screen.getByRole("button", { name: /Добавить/i }));
    expect(onUpdateLanClientAllowlist).not.toHaveBeenCalled();

    // Valid IP merges cleanly with existing allowlist
    fireEvent.change(allowlistInput, { target: { value: "192.168.1.99" } });
    fireEvent.click(screen.getByRole("button", { name: /Добавить/i }));
    await waitFor(() => {
      expect(onUpdateLanClientAllowlist).toHaveBeenCalledWith([
        "192.168.1.10",
        "192.168.1.99",
      ]);
    });

    // Removing existing IP invokes callback with filtered array
    fireEvent.click(
      screen.getByRole("button", {
        name: "Удалить 192.168.1.10 из LAN Allowlist",
      })
    );
    await waitFor(() => {
      expect(onUpdateLanClientAllowlist).toHaveBeenCalledWith([]);
    });
  });

  it("switches QR modes, updates Wi-Fi QR inputs, and toggles iOS/Android guides", async () => {
    render(
      <MobileSetupPanel
        status={{
          ...createDefaultMockStatus(),
          allowRemote: true,
          bindAddr: "0.0.0.0",
          bindMode: "all",
          boundIps: ["0.0.0.0"],
        }}
        lanClientAllowlist={[]}
        onUpdateLanClientAllowlist={onUpdateLanClientAllowlist}
        onSetAllowRemote={onSetAllowRemote}
        onToggleProxy={onToggleProxy}
        onNotify={onNotify}
      />
    );

    await waitFor(() => {
      expect(mockProxyBridge.getNetworkInterfaces).toHaveBeenCalled();
    });

    // Default Certificate QR URL uses detected Wi-Fi IP + port
    expect(
      screen.getAllByText("http://192.168.1.45:8888/ca.crt").length
    ).toBeGreaterThanOrEqual(1);

    fireEvent.click(
      screen.getAllByRole("button", { name: "iOS .mobileconfig" })[0]
    );
    expect(
      screen.getAllByText("http://192.168.1.45:8888/ca.mobileconfig").length
    ).toBeGreaterThanOrEqual(1);

    // Switch to Wi-Fi Proxy QR and toggle password visibility with Security=nopass
    fireEvent.click(screen.getByRole("button", { name: /Wi-Fi Proxy QR/i }));
    const ssidInput = screen.getByLabelText("Имя сети (SSID)");
    fireEvent.change(ssidInput, { target: { value: "CorpGuest" } });
    expect((ssidInput as HTMLInputElement).value).toBe("CorpGuest");
    expect(screen.getByLabelText(/Пароль Wi-Fi/i)).toBeTruthy();

    fireEvent.change(screen.getByLabelText("Защита"), {
      target: { value: "nopass" },
    });
    expect(screen.queryByLabelText(/Пароль Wi-Fi/i)).toBeNull();

    // Platform guide tabs
    const androidTab = screen.getByRole("tab", { name: /Android Guide/i });
    fireEvent.click(androidTab);
    expect(androidTab.getAttribute("aria-selected")).toBe("true");
    expect(screen.getByRole("tabpanel")).toBeTruthy();
  });
});
