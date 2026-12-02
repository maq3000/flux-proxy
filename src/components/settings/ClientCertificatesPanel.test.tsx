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

const {
  listClientCertificatesMock,
  addClientCertificateMock,
  toggleClientCertificateMock,
  removeClientCertificateMock,
  pickOpenFileDialogMock,
} = vi.hoisted(() => ({
  listClientCertificatesMock: vi.fn(),
  addClientCertificateMock: vi.fn(),
  toggleClientCertificateMock: vi.fn(),
  removeClientCertificateMock: vi.fn(),
  pickOpenFileDialogMock: vi.fn(),
}));

vi.mock("../../lib/tauriBridge", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/tauriBridge")>();
  return {
    ...actual,
    isTauriRuntime: () => false,
    proxyBridge: {
      ...actual.proxyBridge,
      listClientCertificates: listClientCertificatesMock,
      addClientCertificate: addClientCertificateMock,
      toggleClientCertificate: toggleClientCertificateMock,
      removeClientCertificate: removeClientCertificateMock,
      pickOpenFileDialog: pickOpenFileDialogMock,
    },
  };
});

import { ClientCertificatesPanel } from "./ClientCertificatesPanel";

describe("ClientCertificatesPanel native OS dialog enforcement (SEC-03 / ADR-05)", () => {
  beforeEach(() => {
    listClientCertificatesMock.mockResolvedValue([]);
    addClientCertificateMock.mockImplementation(
      async (req: AddClientCertificateInput): Promise<ClientCertificateEntry> => ({
        id: "mcert-1",
        domainPattern: req.domainPattern,
        label: req.label ?? req.domainPattern,
        format: req.certPath.toLowerCase().endsWith(".pem") ? "pem" : "pkcs12",
        storedCertPath: req.ephemeral ? "in-memory" : "/vault/mcert-1.identity.pem",
        commonName: "client.corp.local",
        expiresAt: "2030-01-01T00:00:00Z",
        enabled: true,
        ephemeral: Boolean(req.ephemeral),
      })
    );
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it("forbids manual file path typing and requires selection via native OS file dialog", async () => {
    const onNotify = vi.fn();
    const onActiveCountChange = vi.fn();

    const { container } = render(
      <ClientCertificatesPanel
        onNotify={onNotify}
        onActiveCountChange={onActiveCountChange}
      />
    );

    await waitFor(() => {
      expect(listClientCertificatesMock).toHaveBeenCalledTimes(1);
    });

    // No manual text input for certPath or keyPath exists in DOM
    expect(container.querySelector('input[name="certPath"]')).toBeNull();
    expect(container.querySelector('input[name="keyPath"]')).toBeNull();

    // Submitting without choosing a file via native dialog fails validation
    fireEvent.change(
      screen.getByLabelText(/Маска домена/i),
      { target: { value: "*.corp.local" } }
    );
    fireEvent.click(
      screen.getByRole("button", { name: /Добавить клиентский сертификат/i })
    );
    expect(
      screen.getByText(/Выберите файл клиентского сертификата/i)
    ).toBeTruthy();
    expect(addClientCertificateMock).not.toHaveBeenCalled();

    // Select PKCS#12 file strictly via native dialog
    pickOpenFileDialogMock.mockResolvedValueOnce("C:\\secure\\corp-client.p12");
    fireEvent.click(screen.getByRole("button", { name: /Обзор…/i }));

    await waitFor(() => {
      expect(screen.getByTestId("selected-cert-path").textContent).toBe(
        "C:\\secure\\corp-client.p12"
      );
    });
    expect(pickOpenFileDialogMock).toHaveBeenCalledTimes(1);

    fireEvent.change(screen.getByLabelText(/Пароль PKCS#12/i), {
      target: { value: "p12-pass" },
    });
    fireEvent.click(
      screen.getByRole("button", { name: /Добавить клиентский сертификат/i })
    );

    await waitFor(() => {
      expect(addClientCertificateMock).toHaveBeenCalledWith({
        domainPattern: "*.corp.local",
        label: null,
        certPath: "C:\\secure\\corp-client.p12",
        keyPath: null,
        password: "p12-pass",
        enabled: true,
        ephemeral: false,
      });
    });
    expect(onNotify).toHaveBeenCalledWith(
      "mTLS сертификат 'client.corp.local' привязан к '*.corp.local'"
    );
    expect(onActiveCountChange).toHaveBeenLastCalledWith(1);
  });

  it("selects PEM cert and separate key strictly via native dialog and supports clearing selection", async () => {
    const onNotify = vi.fn();
    render(<ClientCertificatesPanel onNotify={onNotify} />);

    await waitFor(() => {
      expect(listClientCertificatesMock).toHaveBeenCalledTimes(1);
    });

    pickOpenFileDialogMock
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
    pickOpenFileDialogMock.mockResolvedValueOnce("/etc/certs/client-2.key");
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
      expect(addClientCertificateMock).toHaveBeenCalledWith({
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
});
