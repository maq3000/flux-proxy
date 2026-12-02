import {
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import {
  afterAll,
  afterEach,
  beforeAll,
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

  it("virtualizes 1000 SSE events with @tanstack/react-virtual inside SseInspectorPanel and updates SafeMonacoEditor", () => {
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
    const editor = screen.getByTestId("monaco-protocol-mock");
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
