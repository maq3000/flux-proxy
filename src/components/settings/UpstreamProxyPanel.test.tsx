import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_UPSTREAM_PROXY_BYPASS_LIST,
  DEFAULT_UPSTREAM_PROXY_CONFIG,
} from "../../types/proxy";
import { UpstreamProxyPanel } from "./UpstreamProxyPanel";

describe("UpstreamProxyPanel", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("validates required host when enabled, updates protocol default port, and saves normalized config", async () => {
    const onSave = vi.fn().mockResolvedValue(undefined);

    render(
      <UpstreamProxyPanel
        config={{
          ...DEFAULT_UPSTREAM_PROXY_CONFIG,
          bypassList: [...DEFAULT_UPSTREAM_PROXY_BYPASS_LIST],
        }}
        proxyPort={8888}
        onSave={onSave}
      />
    );

    expect(screen.getByText("Прямое подключение")).toBeTruthy();

    fireEvent.click(
      screen.getByLabelText("Включить маршрутизацию через вышестоящий прокси")
    );
    expect(screen.getByText("HTTP Chain")).toBeTruthy();

    // Saving enabled upstream proxy without host fails validation cleanly
    fireEvent.click(
      screen.getByRole("button", { name: "Применить Upstream Proxy" })
    );
    expect(onSave).not.toHaveBeenCalled();

    // Switching protocol to SOCKS5 updates default port when unmodified
    fireEvent.click(screen.getByRole("radio", { name: /SOCKS5/i }));
    const portInput = screen.getByPlaceholderText("1080") as HTMLInputElement;
    expect(portInput.value).toBe("1080");

    fireEvent.change(
      screen.getByLabelText("Хост или IP-адрес прокси"),
      { target: { value: "corp-socks.internal" } }
    );
    fireEvent.change(portInput, { target: { value: "1085" } });
    fireEvent.change(screen.getByLabelText("Логин"), {
      target: { value: "build-bot" },
    });

    fireEvent.click(screen.getByRole("button", { name: "+ RFC1918 LAN" }));
    fireEvent.click(
      screen.getByRole("button", { name: "Применить Upstream Proxy" })
    );

    await waitFor(() => {
      expect(onSave).toHaveBeenCalledTimes(1);
    });

    expect(onSave.mock.calls[0][0]).toMatchObject({
      enabled: true,
      protocol: "socks5",
      host: "corp-socks.internal",
      port: 1085,
      username: "build-bot",
    });
    expect(onSave.mock.calls[0][0].bypassList).toContain("10.0.0.0/8");
  });

  it("resets bypass list defaults and clears saved password when requested", async () => {
    const onSave = vi.fn().mockResolvedValue(undefined);

    render(
      <UpstreamProxyPanel
        config={{
          enabled: true,
          protocol: "https",
          host: "secure-gw.example",
          port: 443,
          username: "alice",
          hasPassword: true,
          bypassList: ["custom.local"],
        }}
        proxyPort={8888}
        onSave={onSave}
      />
    );

    expect(screen.getByText("HTTPS Chain")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Очистить пароль" }));
    fireEvent.click(screen.getByRole("button", { name: "По умолчанию" }));
    fireEvent.click(
      screen.getByRole("button", { name: "Применить Upstream Proxy" })
    );

    await waitFor(() => {
      expect(onSave).toHaveBeenCalledTimes(1);
    });

    expect(onSave.mock.calls[0][0]).toMatchObject({
      enabled: true,
      protocol: "https",
      host: "secure-gw.example",
      port: 443,
      password: "",
      bypassList: DEFAULT_UPSTREAM_PROXY_BYPASS_LIST,
    });
  });
});
