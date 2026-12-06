import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { MONACO_MODEL_PATHS } from "../lib/monacoLimits";
import type {
  SessionDetail,
  SseEventRecord,
  WebSocketFrameRecord,
} from "../types/proxy";
import { ContextMenuProvider } from "./ui/ContextMenu";

const { mockProxyBridge, mockDefaultBpConfig } = await vi.hoisted(async () => {
  const { DEFAULT_BREAKPOINT_CONFIG } = await import("../types/proxy");
  const { createMockProxyBridge } = await import("../test/mockProxyBridge");
  return {
    mockProxyBridge: createMockProxyBridge(),
    mockDefaultBpConfig: structuredClone(DEFAULT_BREAKPOINT_CONFIG),
  };
});

vi.mock("../lib/tauriBridge", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/tauriBridge")>();
  return {
    ...actual,
    isTauriRuntime: () => false,
    DEFAULT_BREAKPOINT_CONFIG: mockDefaultBpConfig,
    proxyBridge: mockProxyBridge,
  };
});

vi.mock("../lib/monaco", () => ({
  FLUX_MONACO_THEME: "fluxproxy-active",
  getMonacoThemeName: () => "fluxproxy-active",
  syncMonacoTheme: vi.fn(),
}));

vi.mock("@monaco-editor/react", () => ({
  default: ({
    value,
    language,
    path,
  }: {
    value?: string;
    language?: string;
    path?: string;
  }) => (
    <pre
      data-testid="monaco-protocol-mock"
      data-path={path ?? ""}
      data-language={language ?? ""}
    >
      {value ?? ""}
    </pre>
  ),
}));

import {
  AuthInspectorPanel,
  CachingInspectorPanel,
  MultipartInspectorPanel,
  ProtobufGrpcPanel,
  SseInspectorPanel,
  WebSocketFramesPanel,
} from "./InspectorProtocolPanels";

let originalClientHeightDescriptor: PropertyDescriptor | undefined;
let originalClientWidthDescriptor: PropertyDescriptor | undefined;

beforeAll(() => {
  if (typeof window.ResizeObserver === "undefined") {
    window.ResizeObserver = class ResizeObserver {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
  }
  originalClientHeightDescriptor = Object.getOwnPropertyDescriptor(
    HTMLElement.prototype,
    "clientHeight"
  );
  originalClientWidthDescriptor = Object.getOwnPropertyDescriptor(
    HTMLElement.prototype,
    "clientWidth"
  );
  Object.defineProperty(HTMLElement.prototype, "clientHeight", {
    configurable: true,
    get() {
      return (this as HTMLElement).classList?.contains("filter-table-wrapper")
        ? 320
        : 0;
    },
  });
  Object.defineProperty(HTMLElement.prototype, "clientWidth", {
    configurable: true,
    get() {
      return (this as HTMLElement).classList?.contains("filter-table-wrapper")
        ? 640
        : 0;
    },
  });
});

afterAll(() => {
  if (originalClientHeightDescriptor) {
    Object.defineProperty(
      HTMLElement.prototype,
      "clientHeight",
      originalClientHeightDescriptor
    );
  }
  if (originalClientWidthDescriptor) {
    Object.defineProperty(
      HTMLElement.prototype,
      "clientWidth",
      originalClientWidthDescriptor
    );
  }
});

describe("InspectorProtocolPanels Virtualization ([PERF-04])", () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it("virtualizes 1000 SSE events with @tanstack/react-virtual inside SseInspectorPanel and updates SafeMonacoEditor", async () => {
    const sseEvents: SseEventRecord[] = Array.from(
      { length: 1000 },
      (_, idx) => ({
        index: idx + 1,
        id: `evt-${idx + 1}`,
        event: "message",
        data: JSON.stringify({ seq: idx + 1, token: `tok-${idx + 1}` }),
        retry: null,
        byteLength: 42,
        offsetMs: (idx + 1) * 10,
        timestamp: "2026-12-02T12:00:00.000Z",
      })
    );

    const sseDetail: SessionDetail = {
      summary: {
        id: 501,
        status: 200,
        protocol: "HTTPS/1.1",
        scheme: "https",
        method: "POST",
        host: "api.llm.test",
        path: "/v1/chat/completions",
        url: "https://api.llm.test/v1/chat/completions",
        contentType: "text/event-stream",
        bodySize: 42_000,
        durationMs: 10_000,
        timestamp: "2026-12-02T12:00:00.000Z",
        isMocked: false,
      },
      requestHeaders: [{ name: "Accept", value: "text/event-stream" }],
      responseHeaders: [{ name: "Content-Type", value: "text/event-stream" }],
      requestBodyBase64: "",
      responseBodyBase64: "",
      requestBodyText: null,
      responseBodyText: "",
      clientAddr: "127.0.0.1:52000",
      websocketFrames: [],
      sseEvents,
    };

    const { container } = render(
      <ContextMenuProvider>
        <SseInspectorPanel detail={sseDetail} monacoTheme="fluxproxy-active" />
      </ContextMenuProvider>
    );

    expect(screen.getByText(/1000 SSE чанков/i)).toBeTruthy();

    const dataRows = container.querySelectorAll("tbody tr[data-index]");
    expect(dataRows.length).toBeGreaterThan(0);
    expect(dataRows.length).toBeLessThan(60);

    // Click row #3 and verify Monaco receives updated event JSON under stable URI
    fireEvent.click(dataRows[2]);
    const editor = await screen.findByTestId("monaco-protocol-mock");
    expect(editor.getAttribute("data-path")).toBe(
      MONACO_MODEL_PATHS.inspectorSseEvent
    );
    expect(editor.textContent).toContain('"seq": 3');
  });

  it("virtualizes 1000 WebSocket frames with @tanstack/react-virtual inside WebSocketFramesPanel and preserves INJECTED badge", () => {
    const frames: WebSocketFrameRecord[] = Array.from(
      { length: 1000 },
      (_, idx) => ({
        index: idx + 1,
        direction: idx % 2 === 0 ? "outbound" : "inbound",
        opcode: "text",
        payloadPreview: `frame-payload-${idx + 1}`,
        byteLength: 24,
        timestamp: "2026-12-02T12:00:00.000Z",
        injected: idx === 0,
      })
    );

    const { container } = render(
      <ContextMenuProvider>
        <WebSocketFramesPanel
          frames={frames}
          sessionId={601}
          isWsOpen={true}
        />
      </ContextMenuProvider>
    );

    expect(screen.getByText("1000")).toBeTruthy();

    const dataRows = container.querySelectorAll("tbody tr[data-index]");
    expect(dataRows.length).toBeGreaterThan(0);
    expect(dataRows.length).toBeLessThan(60);

    // First frame has injected=true and renders INJECTED badge
    expect(screen.getByText("INJECTED")).toBeTruthy();
  });
});

describe("InspectorProtocolPanels Protocol & Injection Tabs", () => {
  beforeEach(() => {
    vi.mocked(mockProxyBridge.injectWebSocketFrame).mockReset();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("injects Text, validates JSON, and injects Binary Hex WebSocket frames while hiding injection when closed", async () => {
    const onFrameInjected = vi.fn();
    vi.mocked(mockProxyBridge.injectWebSocketFrame).mockImplementation(
      async (_sessionId, direction, opcode, payload) => ({
        index: 1,
        direction: direction === "server" ? "outbound" : "inbound",
        opcode,
        payloadPreview: payload,
        byteLength: payload.length,
        timestamp: "2026-12-06T12:00:00.000Z",
        injected: true,
      })
    );

    const { rerender } = render(
      <ContextMenuProvider>
        <WebSocketFramesPanel
          frames={[]}
          sessionId={77}
          isWsOpen={true}
          onFrameInjected={onFrameInjected}
        />
      </ContextMenuProvider>
    );

    const input = screen.getByLabelText("Содержимое WebSocket-фрейма");

    // Text mode -> Send to Server
    fireEvent.change(input, { target: { value: "hello-ws" } });
    fireEvent.click(screen.getByRole("button", { name: "Send to Server" }));

    await waitFor(() => {
      expect(mockProxyBridge.injectWebSocketFrame).toHaveBeenCalledWith(
        77,
        "server",
        "text",
        "hello-ws"
      );
      expect(onFrameInjected).toHaveBeenCalledTimes(1);
    });

    // JSON validation blocks invalid JSON without IPC call
    fireEvent.click(screen.getByLabelText("JSON"));
    fireEvent.change(input, { target: { value: "{bad-json" } });
    fireEvent.click(screen.getByRole("button", { name: "Send to Server" }));
    expect(screen.getByText(/Некорректный JSON/i)).toBeTruthy();
    expect(mockProxyBridge.injectWebSocketFrame).toHaveBeenCalledTimes(1);

    // Format JSON prettifies valid JSON
    fireEvent.change(input, { target: { value: '{"a":1}' } });
    fireEvent.click(screen.getByRole("button", { name: /Format JSON/i }));
    expect((input as HTMLTextAreaElement).value).toBe('{\n  "a": 1\n}');

    // Hex (Binary) -> Send to Client
    fireEvent.click(screen.getByLabelText("Hex (Binary)"));
    fireEvent.change(input, { target: { value: "0a 1b" } });
    fireEvent.click(screen.getByRole("button", { name: "Send to Client" }));
    await waitFor(() => {
      expect(mockProxyBridge.injectWebSocketFrame).toHaveBeenLastCalledWith(
        77,
        "client",
        "binary",
        "0a 1b"
      );
    });

    // Closed WS hides injection form
    rerender(
      <ContextMenuProvider>
        <WebSocketFramesPanel frames={[]} sessionId={77} isWsOpen={false} />
      </ContextMenuProvider>
    );
    expect(screen.queryByLabelText("Содержимое WebSocket-фрейма")).toBeNull();
  });

  it("renders empty SseInspectorPanel, MultipartInspectorPanel, ProtobufGrpcPanel, AuthInspectorPanel, and CachingInspectorPanel", () => {
    const emptyDetail: SessionDetail = {
      summary: {
        id: 88,
        status: 200,
        protocol: "HTTPS/2",
        scheme: "https",
        method: "POST",
        host: "api.inspect.test",
        path: "/upload",
        url: "https://api.inspect.test/upload",
        contentType: "application/json",
        bodySize: 0,
        durationMs: 25,
        timestamp: "2026-12-06T12:00:00.000Z",
        isMocked: false,
      },
      requestHeaders: [],
      responseHeaders: [],
      requestBodyBase64: "",
      responseBodyBase64: "",
      requestBodyText: null,
      responseBodyText: "",
      clientAddr: "127.0.0.1:50000",
      websocketFrames: [],
      sseEvents: [],
    };

    const { rerender } = render(
      <ContextMenuProvider>
        <SseInspectorPanel detail={emptyDetail} monacoTheme="fluxproxy-active" />
      </ContextMenuProvider>
    );
    expect(document.body.textContent).toBeTruthy();

    // Multipart form-data
    const multipartText = [
      "--BOUND123",
      'Content-Disposition: form-data; name="username"',
      "",
      "alice",
      "--BOUND123",
      'Content-Disposition: form-data; name="avatar"; filename="pic.txt"',
      "Content-Type: text/plain",
      "",
      "hello-file",
      "--BOUND123--",
      "",
    ].join("\r\n");

    rerender(
      <ContextMenuProvider>
        <MultipartInspectorPanel
          headers={[
            {
              name: "Content-Type",
              value: "multipart/form-data; boundary=BOUND123",
            },
          ]}
          bodyBase64={btoa(multipartText)}
          bodyText={multipartText}
        />
      </ContextMenuProvider>
    );
    expect(screen.getByText(/multipart\/form-data \(2 частей\)/i)).toBeTruthy();
    expect(screen.getByText("username")).toBeTruthy();
    fireEvent.click(screen.getByText("avatar"));
    expect(screen.getByText(/hello-file/)).toBeTruthy();

    // Protobuf / gRPC wire decode (field #1 string "hi" -> bytes 0x0a 0x02 'h' 'i')
    const protoBytes = Uint8Array.from([0x0a, 0x02, 0x68, 0x69]);
    rerender(
      <ProtobufGrpcPanel
        headers={[{ name: "Content-Type", value: "application/x-protobuf" }]}
        bodyBase64={btoa(String.fromCharCode(...protoBytes))}
        monacoTheme="fluxproxy-active"
      />
    );
    expect(screen.getByText("Raw Protobuf Wire")).toBeTruthy();

    // Auth Inspector (JWT Bearer + TextWizard button)
    const toBase64Url = (s: string) =>
      btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    const jwtHeader = toBase64Url('{"alg":"HS256","typ":"JWT"}');
    const jwtPayload = toBase64Url('{"sub":"u-42"}');
    const jwtToken = `${jwtHeader}.${jwtPayload}.sig`;
    const onOpenTextWizard = vi.fn();

    rerender(
      <AuthInspectorPanel
        detail={{
          ...emptyDetail,
          requestHeaders: [
            { name: "Authorization", value: `Bearer ${jwtToken}` },
          ],
        }}
        onOpenTextWizard={onOpenTextWizard}
      />
    );
    expect(screen.getByText(/JWT Header/i)).toBeTruthy();
    expect(screen.getByText(/"sub":\s*"u-42"/)).toBeTruthy();
    fireEvent.click(
      screen.getByRole("button", { name: /Открыть в TextWizard/i })
    );
    expect(onOpenTextWizard).toHaveBeenCalledWith(jwtToken, "jwt");

    // Caching Inspector (RFC 9111)
    rerender(
      <CachingInspectorPanel
        detail={{
          ...emptyDetail,
          requestHeaders: [
            { name: "If-None-Match", value: '"v1"' },
          ],
          responseHeaders: [
            { name: "Cache-Control", value: "public, max-age=60" },
            { name: "ETag", value: '"v2"' },
            { name: "Age", value: "12" },
          ],
        }}
      />
    );
    expect(screen.getByText("Разрешено")).toBeTruthy();
    expect(screen.getByText(/Age: 12s/)).toBeTruthy();
    expect(screen.getByText(/If-None-Match: "v1"/)).toBeTruthy();
  });
});
