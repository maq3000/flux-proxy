import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  AddClientCertificateInput,
  ClientCertificateEntry,
} from "../../types/proxy";

const { mockState, mockProxyBridge, mockDefaultBpConfig, resetMockEnv } =
  await vi.hoisted(async () => {
    const { DEFAULT_BREAKPOINT_CONFIG } = await import("../../types/proxy");
    const { createStatefulMockProxyBridge } = await import(
      "../../test/mockProxyBridge"
    );
    const env = createStatefulMockProxyBridge({
      clientCerts: [],
    });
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

import { ClientCertificatesPanel } from "./ClientCertificatesPanel";

describe("ClientCertificatesPanel native OS dialog enforcement (SEC-03 / ADR-05)", () => {
  const onNotify = vi.fn();
  const onActiveCountChange = vi.fn();

  beforeEach(() => {
    resetMockEnv();
    mockState.clientCerts = [];
    onNotify.mockReset();
    onActiveCountChange.mockReset();
    mockProxyBridge.listClientCertificates.mockImplementation(async () =>
      structuredClone(mockState.clientCerts)
    );
    mockProxyBridge.addClientCertificate.mockImplementation(
      async (req: AddClientCertificateInput): Promise<ClientCertificateEntry> => {
        const created: ClientCertificateEntry = {
          id: "mcert-1",
          domainPattern: req.domainPattern,
          label: req.label ?? req.domainPattern,
          format: req.certPath.toLowerCase().endsWith(".pem") ? "pem" : "pkcs12",
          storedCertPath: req.ephemeral
            ? "in-memory"
            : "/vault/mcert-1.identity.pem",
          commonName: "client.corp.local",
          expiresAt: "2030-01-01T00:00:00Z",
          enabled: true,
          ephemeral: Boolean(req.ephemeral),
        };
        mockState.clientCerts = [...mockState.clientCerts, created];
        return structuredClone(created);
      }
    );
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("renders zero manual certificate path text inputs and uses native OS pickers for PKCS#12 flow", async () => {
    render(
      <ClientCertificatesPanel
        onNotify={onNotify}
        onActiveCountChange={onActiveCountChange}
      />
    );

    await waitFor(() => {
      expect(mockProxyBridge.listClientCertificates).toHaveBeenCalledTimes(1);
    });

    // SEC-03: no free-text path inputs allowed
    expect(document.querySelector('input[name="certPath"]')).toBeNull();
    expect(document.querySelector('input[name="keyPath"]')).toBeNull();

    const browseBtn = screen.getByRole("button", { name: /Обзор…/i });
    const domainInput = screen.getByLabelText(/Маска домена/i);

    // Submitting without picking a certificate blocks IPC and announces validation feedback
    fireEvent.change(domainInput, { target: { value: "api.corp.local" } });
    fireEvent.click(
      screen.getByRole("button", { name: /Добавить клиентский сертификат/i })
    );

    expect(mockProxyBridge.addClientCertificate).not.toHaveBeenCalled();
    expect(
      screen.getByText(/Выберите файл клиентского сертификата/i)
    ).toBeTruthy();

    // Native file picker sets PKCS#12 path and reveals password field instead of PEM key picker
    mockProxyBridge.pickOpenFileDialog.mockResolvedValueOnce(
      "/etc/certs/client.p12"
    );
    fireEvent.click(browseBtn);

    await waitFor(() => {
      expect(mockProxyBridge.pickOpenFileDialog).toHaveBeenCalledWith({
        title: "Выберите клиентский сертификат (.p12, .pfx, .pem)",
        filters: [
          {
            name: "Client Certificates",
            extensions: ["p12", "pfx", "pem", "crt", "cer"],
          },
          { name: "PKCS#12 Archive", extensions: ["p12", "pfx"] },
          { name: "PEM Certificate", extensions: ["pem", "crt", "cer"] },
        ],
      });
    });

    expect(screen.getByTestId("selected-cert-path").textContent).toBe(
      "/etc/certs/client.p12"
    );

    const passwordInput = screen.getByLabelText(/Пароль PKCS#12/i);
    fireEvent.change(passwordInput, { target: { value: "top-secret" } });

    fireEvent.click(
      screen.getByRole("button", { name: /Добавить клиентский сертификат/i })
    );

    await waitFor(() => {
      expect(mockProxyBridge.addClientCertificate).toHaveBeenCalledWith({
        domainPattern: "api.corp.local",
        label: null,
        certPath: "/etc/certs/client.p12",
        keyPath: null,
        password: "top-secret",
        enabled: true,
        ephemeral: false,
      });
    });
  });

  it("picks separate PEM private key file via native OS dialog when .pem cert is chosen", async () => {
    render(
      <ClientCertificatesPanel
        onNotify={onNotify}
        onActiveCountChange={onActiveCountChange}
      />
    );

    await waitFor(() => {
      expect(mockProxyBridge.listClientCertificates).toHaveBeenCalledTimes(1);
    });

    mockProxyBridge.pickOpenFileDialog
      .mockResolvedValueOnce("/etc/certs/client.pem")
      .mockResolvedValueOnce("/etc/certs/client.key");

    fireEvent.change(screen.getByLabelText(/Маска домена/i), {
      target: { value: "api.partner.local" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Обзор…/i }));

    await waitFor(() => {
      expect(screen.getByTestId("selected-cert-path").textContent).toBe(
        "/etc/certs/client.pem"
      );
    });

    // PEM branch opens native key picker with zero editable text inputs
    expect(document.querySelector('input[name="keyPath"]')).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /Ключ…/i }));
    await waitFor(() => {
      expect(screen.getByTestId("selected-key-path").textContent).toBe(
        "/etc/certs/client.key"
      );
    });

    // Clear key selection works cleanly
    fireEvent.click(
      screen.getByRole("button", { name: /Очистить выбранный файл ключа/i })
    );
    expect(screen.getByTestId("selected-key-path").textContent).toContain(
      "Ключ внутри .pem"
    );

    // Re-pick key and submit
    mockProxyBridge.pickOpenFileDialog.mockResolvedValueOnce(
      "/etc/certs/client-2.key"
    );
    fireEvent.click(screen.getByRole("button", { name: /Ключ…/i }));
    await waitFor(() => {
      expect(screen.getByTestId("selected-key-path").textContent).toBe(
        "/etc/certs/client-2.key"
      );
    });

    fireEvent.click(
      screen.getByRole("button", { name: /Добавить клиентский сертификат/i })
    );

    await waitFor(() => {
      expect(mockProxyBridge.addClientCertificate).toHaveBeenCalledWith({
        domainPattern: "api.partner.local",
        label: null,
        certPath: "/etc/certs/client.pem",
        keyPath: "/etc/certs/client-2.key",
        password: null,
        enabled: true,
        ephemeral: false,
      });
    });
  });

  it("supports ephemeral RAM-only certificates, toggling, removing, and error reporting", async () => {
    render(
      <ClientCertificatesPanel
        onNotify={onNotify}
        onActiveCountChange={onActiveCountChange}
      />
    );

    await waitFor(() => {
      expect(mockProxyBridge.listClientCertificates).toHaveBeenCalledTimes(1);
    });

    mockProxyBridge.pickOpenFileDialog.mockResolvedValueOnce(
      "/tmp/session-only.p12"
    );
    fireEvent.change(screen.getByLabelText(/Маска домена/i), {
      target: { value: "ephemeral.corp.local" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Обзор…/i }));

    await waitFor(() => {
      expect(screen.getByTestId("selected-cert-path").textContent).toBe(
        "/tmp/session-only.p12"
      );
    });

    const ephemeralCheckbox = screen.getByRole("checkbox", {
      name: /Session-only/i,
    });
    fireEvent.click(ephemeralCheckbox);
    expect(
      screen.getByText(/Хранится только в RAM на время текущей сессии/i)
    ).toBeTruthy();

    fireEvent.click(
      screen.getByRole("button", { name: /Добавить клиентский сертификат/i })
    );

    await waitFor(() => {
      expect(mockProxyBridge.addClientCertificate).toHaveBeenCalledWith(
        expect.objectContaining({
          domainPattern: "ephemeral.corp.local",
          ephemeral: true,
        })
      );
    });

    await waitFor(() => {
      expect(
        screen.getByLabelText(
          "Использовать клиентский сертификат для ephemeral.corp.local"
        )
      ).toBeTruthy();
    });

    expect(onActiveCountChange).toHaveBeenLastCalledWith(1);

    const toggleCheckbox = screen.getByLabelText(
      "Использовать клиентский сертификат для ephemeral.corp.local"
    ) as HTMLInputElement;
    fireEvent.click(toggleCheckbox);

    await waitFor(() => {
      expect(mockProxyBridge.toggleClientCertificate).toHaveBeenCalledWith(
        "mcert-1",
        false
      );
    });
    expect(onActiveCountChange).toHaveBeenLastCalledWith(0);

    // Toggle failure displays error feedback
    mockProxyBridge.toggleClientCertificate.mockRejectedValueOnce(
      new Error("keystore locked")
    );
    fireEvent.click(toggleCheckbox);
    await waitFor(() => {
      expect(screen.getByText(/keystore locked/i)).toBeTruthy();
    });

    // Remove certificate entry
    fireEvent.click(
      screen.getByRole("button", {
        name: "Удалить сертификат для ephemeral.corp.local",
      })
    );
    await waitFor(() => {
      expect(mockProxyBridge.removeClientCertificate).toHaveBeenCalledWith(
        "mcert-1"
      );
    });
  });
});
