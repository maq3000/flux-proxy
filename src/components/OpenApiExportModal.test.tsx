import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionDetail } from "../types/proxy";

const { mockGetSessionDetail, mockLoadSessionBody } = vi.hoisted(() => ({
  mockGetSessionDetail: vi.fn(),
  mockLoadSessionBody: vi.fn(),
}));

vi.mock("../lib/monaco", () => ({
  FLUX_MONACO_THEME: "fluxproxy-active",
  getMonacoThemeName: () => "fluxproxy-active",
  syncMonacoTheme: vi.fn(),
}));

vi.mock("@monaco-editor/react", () => ({
  default: ({ path }: { path?: string }) => (
    <div data-testid="monaco-openapi" data-path={path ?? ""} />
  ),
}));

vi.mock("../lib/tauriBridge", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/tauriBridge")>();
  return {
    ...actual,
    isTauriRuntime: () => false,
    proxyBridge: {
      ...actual.proxyBridge,
      getSessionDetail: mockGetSessionDetail,
      loadSessionBody: mockLoadSessionBody,
    },
  };
});

import { OpenApiExportModal } from "./OpenApiExportModal";

beforeAll(() => {
  HTMLDialogElement.prototype.showModal = vi.fn(function (
    this: HTMLDialogElement
  ) {
    this.setAttribute("open", "");
  });
  HTMLDialogElement.prototype.close = vi.fn(function (
    this: HTMLDialogElement
  ) {
    this.removeAttribute("open");
  });
});

afterEach(() => {
  cleanup();
});

beforeEach(() => {
  vi.clearAllMocks();
});

function makeOffloadedDetail(id: number, requestSize: number): SessionDetail {
  return {
    summary: {
      id,
      status: 200,
      protocol: "HTTPS/2",
      scheme: "https",
      method: "POST",
      host: "api.example.com",
      path: `/items/${id}`,
      url: `https://api.example.com/items/${id}`,
      contentType: "application/json",
      bodySize: 64,
      durationMs: 12,
      timestamp: "2026-11-26T12:00:00Z",
      isMocked: false,
      requestSize,
    },
    requestHeaders: [{ name: "Content-Type", value: "application/json" }],
    responseHeaders: [{ name: "Content-Type", value: "application/json" }],
    requestBodyBase64: "",
    responseBodyBase64: "e30=",
    requestBodyText: null,
    responseBodyText: "{}",
    requestBodyOffloaded: true,
    bodyOffloaded: false,
    clientAddr: "127.0.0.1:5000",
    websocketFrames: [],
  };
}

describe("OpenApiExportModal pre-hydration requestSize guard [BUG-09]", () => {
  it("skips loadSessionBody for offloaded requests > 5 MiB while hydrating requests <= 5 MiB", async () => {
    const oversizedReqId = 101;
    const normalReqId = 102;

    mockGetSessionDetail.mockImplementation(async (id: number) => {
      if (id === oversizedReqId) {
        return makeOffloadedDetail(oversizedReqId, 6 * 1024 * 1024);
      }
      return makeOffloadedDetail(normalReqId, 1024 * 1024);
    });

    mockLoadSessionBody.mockResolvedValue({
      id: normalReqId,
      isResponse: false,
      bodyBase64: "e30=",
      bodyText: '{"name":"flux"}',
      bodySize: 15,
    });

    render(
      <OpenApiExportModal
        open={true}
        selectedIds={[oversizedReqId, normalReqId]}
        allSessionIds={[oversizedReqId, normalReqId]}
        resolvedTheme="dark"
        onClose={vi.fn()}
      />
    );

    await waitFor(() => {
      expect(mockGetSessionDetail).toHaveBeenCalledTimes(2);
      expect(mockLoadSessionBody).toHaveBeenCalledTimes(1);
    });

    expect(mockLoadSessionBody).not.toHaveBeenCalledWith(oversizedReqId, false);
    expect(mockLoadSessionBody).toHaveBeenCalledWith(normalReqId, false);
  });

  it("streams SessionDetails sequentially (concurrency = 1) and skips CONNECT and GET request body hydration ([CONC-07])", async () => {
    let inFlight = 0;
    let maxInFlight = 0;

    mockGetSessionDetail.mockImplementation(async (id: number) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await Promise.resolve();
      await Promise.resolve();
      inFlight -= 1;

      if (id === 1) {
        return {
          ...makeOffloadedDetail(1, 256),
          summary: {
            ...makeOffloadedDetail(1, 256).summary,
            method: "CONNECT",
            path: "",
            url: "https://tunnel.example.com:443",
          },
        };
      }
      if (id === 2) {
        return {
          ...makeOffloadedDetail(2, 1024),
          summary: {
            ...makeOffloadedDetail(2, 1024).summary,
            method: "GET",
            path: "/users",
            url: "https://api.example.com/users",
          },
          requestBodyOffloaded: true,
        };
      }
      return makeOffloadedDetail(3, 512);
    });

    mockLoadSessionBody.mockResolvedValue({
      id: 3,
      isResponse: false,
      bodyBase64: "e30=",
      bodyText: '{"item":"flux"}',
      bodySize: 15,
    });

    render(
      <OpenApiExportModal
        open={true}
        selectedIds={[1, 2, 3]}
        allSessionIds={[1, 2, 3]}
        resolvedTheme="dark"
        onClose={vi.fn()}
      />
    );

    await waitFor(() => {
      expect(mockGetSessionDetail).toHaveBeenCalledTimes(3);
      expect(screen.getByTestId("monaco-openapi")).toBeTruthy();
    });

    expect(maxInFlight).toBe(1);
    expect(mockLoadSessionBody).not.toHaveBeenCalledWith(1, false);
    expect(mockLoadSessionBody).not.toHaveBeenCalledWith(1, true);
    expect(mockLoadSessionBody).not.toHaveBeenCalledWith(2, false);
    expect(mockLoadSessionBody).toHaveBeenCalledWith(3, false);
  });

  it("does not re-fetch sessions when API Title, Format, or Include Examples change ([CONC-07])", async () => {
    mockGetSessionDetail.mockResolvedValue({
      ...makeOffloadedDetail(201, 128),
      requestBodyOffloaded: false,
      requestBodyText: '{"query":"hello"}',
      summary: {
        ...makeOffloadedDetail(201, 128).summary,
        path: "/search",
        url: "https://api.example.com/search",
      },
    });

    render(
      <OpenApiExportModal
        open={true}
        selectedIds={[201]}
        allSessionIds={[201]}
        resolvedTheme="dark"
        onClose={vi.fn()}
      />
    );

    await waitFor(() => {
      expect(screen.getByTestId("monaco-openapi")).toBeTruthy();
    });
    expect(mockGetSessionDetail).toHaveBeenCalledTimes(1);

    fireEvent.change(screen.getByLabelText("API Title"), {
      target: { value: "Custom Partner API" },
    });
    fireEvent.click(screen.getByRole("tab", { name: /^json$/i }));
    fireEvent.click(screen.getByLabelText(/Include Examples/i));

    await Promise.resolve();
    expect(mockGetSessionDetail).toHaveBeenCalledTimes(1);
    expect(mockLoadSessionBody).not.toHaveBeenCalled();
  });

  it("renders MonacoSizeGuardNotice when serialized OpenAPI spec exceeds 2 MiB ([CONC-07])", async () => {
    const ids = Array.from({ length: 90 }, (_, idx) => 1000 + idx);
    const largeSampleBody = JSON.stringify(
      Object.fromEntries(
        Array.from({ length: 80 }, (_, k) => [
          `field_${k}_${"k".repeat(48)}`,
          "v".repeat(160),
        ])
      )
    );

    mockGetSessionDetail.mockImplementation(async (id: number) => ({
      ...makeOffloadedDetail(id, largeSampleBody.length),
      requestBodyOffloaded: false,
      bodyOffloaded: false,
      requestBodyText: largeSampleBody,
      responseBodyText: largeSampleBody,
      summary: {
        ...makeOffloadedDetail(id, largeSampleBody.length).summary,
        path: `/resources/endpoint_${id}`,
        url: `https://api.example.com/resources/endpoint_${id}`,
      },
    }));

    render(
      <OpenApiExportModal
        open={true}
        selectedIds={ids}
        allSessionIds={ids}
        resolvedTheme="dark"
        onClose={vi.fn()}
      />
    );

    await waitFor(
      () => {
        expect(screen.getByTestId("monaco-size-guard-notice")).toBeTruthy();
      },
      { timeout: 10_000 }
    );
    expect(screen.queryByTestId("monaco-openapi")).toBeNull();
  });
});
