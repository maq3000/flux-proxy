import React from "react";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useProxyStore } from "../stores/proxyStore";
import type { SessionDetail } from "../types/proxy";
import { ContextMenuProvider } from "./ui/ContextMenu";

const { mockBridge } = await vi.hoisted(async () => {
  const { createStatefulMockProxyBridge } = await import(
    "../test/mockProxyBridge"
  );
  const env = createStatefulMockProxyBridge();
  return { mockBridge: env.bridge };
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
      data-testid="monaco-inspector-mock"
      data-language={language ?? ""}
      data-path={path ?? ""}
    >
      {value ?? ""}
    </pre>
  ),
}));

vi.mock("../lib/tauriBridge", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/tauriBridge")>();
  return {
    ...actual,
    isTauriRuntime: () => false,
    proxyBridge: mockBridge,
  };
});

import { SessionInspector } from "./SessionInspector";

function makeDetail(
  overrides: Partial<SessionDetail> = {},
  summaryOverrides: Partial<SessionDetail["summary"]> = {}
): SessionDetail {
  return {
    summary: {
      id: 10,
      status: 200,
      protocol: "HTTPS/1.1",
      scheme: "https",
      method: "POST",
      host: "api.example.com",
      path: "/v1/orders?page=2&sort=desc",
      url: "https://api.example.com/v1/orders?page=2&sort=desc",
      contentType: "application/json",
      bodySize: 28,
      durationMs: 42,
      ttfbMs: 18,
      timestamp: "12:00:00.000",
      isMocked: false,
      ...summaryOverrides,
    },
    requestHeaders: [
      { name: "Host", value: "api.example.com" },
      { name: "Cookie", value: "session_id=abc123; theme=dark" },
      { name: "Content-Type", value: "application/json" },
    ],
    responseHeaders: [
      { name: "Content-Type", value: "application/json" },
      { name: "Set-Cookie", value: "csrf=xyz999; HttpOnly" },
    ],
    requestBodyBase64: btoa('{"query":"hello"}'),
    responseBodyBase64: btoa('{"ok":true,"count":3}'),
    requestBodyText: '{"query":"hello"}',
    responseBodyText: '{"ok":true,"count":3}',
    clientAddr: "127.0.0.1:51000",
    websocketFrames: [],
    ...overrides,
  };
}

function renderInspector(
  overrides: Partial<React.ComponentProps<typeof SessionInspector>> = {}
) {
  const props: React.ComponentProps<typeof SessionInspector> = {
    detail: makeDetail(),
    resolvedTheme: "dark",
    onReplaySession: vi.fn(),
    onSendToComposer: vi.fn(),
    onChangeInspectorPosition: vi.fn(),
    onNotify: vi.fn(),
    ...overrides,
  };
  return {
    props,
    ...render(
      <ContextMenuProvider>
        <SessionInspector {...props} />
      </ContextMenuProvider>
    ),
  };
}

describe("SessionInspector", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useProxyStore.setState({ sessions: [] });
  });

  afterEach(() => {
    cleanup();
    useProxyStore.setState({ sessions: [] });
  });

  it("renders empty guidance state when no session is selected", () => {
    renderInspector({ detail: null });
    expect(screen.getByText("Session Inspector")).toBeTruthy();
    expect(
      screen.getByText(
        /Выберите любую HTTP, HTTPS, SSE, gRPC или WebSocket сессию/i
      )
    ).toBeTruthy();
  });

  it("switches Request/Response tabs (Headers, Params, Cookies, Raw, Hex) and Inspector/Statistics view mode", async () => {
    renderInspector();

    // Default Headers tab shows request & response headers
    expect(screen.getAllByText("api.example.com").length).toBeGreaterThan(0);

    // Params tab parses URL query string
    fireEvent.click(screen.getByRole("button", { name: /^Params/i }));
    expect(screen.getByText("page")).toBeTruthy();
    expect(screen.getByText("2")).toBeTruthy();
    expect(screen.getByText("sort")).toBeTruthy();

    // Cookies tab shows parsed request cookies
    fireEvent.click(screen.getAllByRole("button", { name: /^Cookies/i })[0]);
    expect(screen.getByText("session_id")).toBeTruthy();
    expect(screen.getByText("abc123")).toBeTruthy();

    // Switch to Statistics mode inside inspector
    fireEvent.click(screen.getByRole("button", { name: /^Statistics/i }));
    expect(
      screen
        .getByRole("button", { name: /^Statistics/i })
        .getAttribute("aria-pressed")
    ).toBe("true");
    expect(await screen.findByText(/#10 · POST api\.example\.com/i)).toBeTruthy();

    // Return to Inspectors mode
    fireEvent.click(screen.getByRole("button", { name: /^Inspectors/i }));
    expect(
      screen.getAllByRole("button", { name: /^Raw$/i }).length
    ).toBeGreaterThanOrEqual(2);
  });

  it("renders safe SVG source text instead of active <img> and triggers lazy offloaded body fetch", async () => {
    const svgDetail = makeDetail(
      {
        responseBodyText: "<svg><circle r='5'/></svg>",
        responseBodyBase64: btoa("<svg><circle r='5'/></svg>"),
      },
      { contentType: "image/svg+xml" }
    );
    const { rerender, container } = renderInspector({ detail: svgDetail });

    fireEvent.click(screen.getByRole("button", { name: /^Image/i }));
    expect(
      screen.getByText(/SVG-изображение/i)
    ).toBeTruthy();
    expect(container.querySelector("img")).toBeNull();
    expect(screen.getByText("<svg><circle r='5'/></svg>")).toBeTruthy();

    // Offloaded response body fetches lazily on button click
    const offloadedDetail = makeDetail(
      {
        bodyOffloaded: true,
        responseBodyBase64: "",
        responseBodyText: null,
      },
      { id: 77, bodySize: 512_000 }
    );
    mockBridge.loadSessionBody.mockResolvedValueOnce({
      id: 77,
      isResponse: true,
      bodyBase64: btoa('{"lazy":true}'),
      bodyText: '{"lazy":true}',
      bodySize: 13,
    });

    rerender(
      <ContextMenuProvider>
        <SessionInspector
          detail={offloadedDetail}
          resolvedTheme="dark"
          onSendToComposer={vi.fn()}
          onReplaySession={vi.fn()}
        />
      </ContextMenuProvider>
    );

    fireEvent.click(screen.getAllByRole("button", { name: /^JSON$/i })[1]);
    fireEvent.click(
      screen.getByRole("button", { name: /Загрузить тело ответа/i })
    );

    await waitFor(() => {
      expect(mockBridge.loadSessionBody).toHaveBeenCalledWith(77, true);
    });
    await waitFor(() => {
      expect(
        screen.getAllByTestId("monaco-inspector-mock").some((el) =>
          el.textContent?.includes('"lazy": true')
        )
      ).toBe(true);
    });
  });

  it("invokes Replay, Send to Composer, and Dock position actions from summary toolbar", () => {
    const { props } = renderInspector({ inspectorPosition: "bottom" });

    fireEvent.click(screen.getByRole("button", { name: /Replay/i }));
    expect(props.onReplaySession).toHaveBeenCalledWith(10);

    fireEvent.click(screen.getByRole("button", { name: /Composer/i }));
    expect(props.onSendToComposer).toHaveBeenCalledWith(10);

    fireEvent.click(screen.getByTitle("Dock Inspector to Right"));
    expect(props.onChangeInspectorPosition).toHaveBeenCalledWith("right");
  });

  it("validates markedColor before rendering annotation boxShadow and backgroundColor [SEC-07]", () => {
    const validMarked = makeDetail(
      {},
      {
        id: 21,
        markedColor: "#10b981",
        comment: "Good response",
      }
    );
    const { rerender } = renderInspector({ detail: validMarked });
    const validText = screen.getByText("Good response");
    const validBar = validText.parentElement?.parentElement as HTMLDivElement;
    expect(validBar.style.boxShadow).toBe("inset 3px 0 0 0 #10b981");
    expect(validBar.style.backgroundColor).toBeTruthy();

    const maliciousMarked = makeDetail(
      {},
      {
        id: 22,
        markedColor: "red; background-image: url(javascript:alert(1))",
        comment: "Injection attempt",
      }
    );
    rerender(
      <ContextMenuProvider>
        <SessionInspector
          detail={maliciousMarked}
          resolvedTheme="dark"
          onSendToComposer={vi.fn()}
          onReplaySession={vi.fn()}
        />
      </ContextMenuProvider>
    );
    const malText = screen.getByText("Injection attempt");
    const malBar = malText.parentElement?.parentElement as HTMLDivElement;
    expect(malBar.style.boxShadow).toBe("");
    expect(malBar.style.backgroundColor).toBe("");
  });

  it("resets loadedRespEntry and loadedReqEntry caches when switching session.id ([CONC-07])", async () => {
    const sessionA = makeDetail(
      {
        bodyOffloaded: true,
        requestBodyOffloaded: true,
        requestBodyBase64: "",
        responseBodyBase64: "",
        requestBodyText: null,
        responseBodyText: null,
      },
      { id: 701, bodySize: 400_000, requestSize: 300_000 }
    );
    const sessionB = makeDetail(
      {
        bodyOffloaded: true,
        requestBodyOffloaded: true,
        requestBodyBase64: "",
        responseBodyBase64: "",
        requestBodyText: null,
        responseBodyText: null,
      },
      { id: 702, bodySize: 450_000, requestSize: 350_000 }
    );

    mockBridge.loadSessionBody.mockImplementation(
      async (id: number, isResponse: boolean) => ({
        id,
        isResponse,
        bodyBase64: btoa(isResponse ? '{"loadedResp":701}' : '{"loadedReq":701}'),
        bodyText: isResponse ? '{"loadedResp":701}' : '{"loadedReq":701}',
        bodySize: 20,
      })
    );

    const { rerender } = renderInspector({ detail: sessionA });

    // Switch request to JSON and response to JSON, then load both offloaded bodies for #701
    fireEvent.click(screen.getAllByRole("button", { name: /^JSON$/i })[0]);
    fireEvent.click(screen.getAllByRole("button", { name: /^JSON$/i })[1]);
    fireEvent.click(
      screen.getByRole("button", { name: /Загрузить тело запроса/i })
    );
    fireEvent.click(
      screen.getByRole("button", { name: /Загрузить тело ответа/i })
    );

    await waitFor(() => {
      expect(mockBridge.loadSessionBody).toHaveBeenCalledWith(701, false);
      expect(mockBridge.loadSessionBody).toHaveBeenCalledWith(701, true);
    });
    await waitFor(() => {
      const editors = screen.getAllByTestId("monaco-inspector-mock");
      expect(editors.some((el) => el.textContent?.includes('"loadedReq": 701'))).toBe(true);
      expect(editors.some((el) => el.textContent?.includes('"loadedResp": 701'))).toBe(true);
    });

    // Switch to session #702, then back to session #701 -> caches must be cleared
    rerender(
      <ContextMenuProvider>
        <SessionInspector
          detail={sessionB}
          resolvedTheme="dark"
          onSendToComposer={vi.fn()}
          onReplaySession={vi.fn()}
        />
      </ContextMenuProvider>
    );
    rerender(
      <ContextMenuProvider>
        <SessionInspector
          detail={sessionA}
          resolvedTheme="dark"
          onSendToComposer={vi.fn()}
          onReplaySession={vi.fn()}
        />
      </ContextMenuProvider>
    );

    expect(
      screen.getByRole("button", { name: /Загрузить тело запроса/i })
    ).toBeTruthy();
    expect(
      screen.getByRole("button", { name: /Загрузить тело ответа/i })
    ).toBeTruthy();
  });

  it("resets loadedRespEntry and loadedReqEntry caches when store sessions clear to empty ([CONC-07])", async () => {
    const sessionA = makeDetail(
      {
        bodyOffloaded: true,
        responseBodyBase64: "",
        responseBodyText: null,
      },
      { id: 703, bodySize: 400_000 }
    );
    useProxyStore.setState({ sessions: [sessionA.summary] });

    mockBridge.loadSessionBody.mockResolvedValueOnce({
      id: 703,
      isResponse: true,
      bodyBase64: btoa('{"cached":703}'),
      bodyText: '{"cached":703}',
      bodySize: 14,
    });

    renderInspector({ detail: sessionA });

    fireEvent.click(screen.getAllByRole("button", { name: /^JSON$/i })[1]);
    fireEvent.click(
      screen.getByRole("button", { name: /Загрузить тело ответа/i })
    );

    await waitFor(() => {
      expect(
        screen
          .getAllByTestId("monaco-inspector-mock")
          .some((el) => el.textContent?.includes('"cached": 703'))
      ).toBe(true);
    });

    // Clearing global store sessions (true -> false) wipes hydrated response cache immediately
    await act(async () => {
      useProxyStore.setState({ sessions: [] });
    });

    expect(
      screen.getByRole("button", { name: /Загрузить тело ответа/i })
    ).toBeTruthy();
  });

  it("defers large JSON (> 512 KiB) formatting until Format JSON click and handles Ctrl+2 without sync blocking ([PERF-04])", async () => {
    const compactJson = JSON.stringify({ payload: "x".repeat(540 * 1024) });
    const largeDetail = makeDetail(
      {
        responseBodyText: compactJson,
        responseBodyBase64: "",
      },
      {
        id: 801,
        contentType: "application/json",
        bodySize: compactJson.length,
      }
    );

    renderInspector({ detail: largeDetail });

    expect(screen.getByRole("button", { name: "Format JSON" })).toBeTruthy();
    expect(
      screen.getByText(/показан без блокировки UI/i)
    ).toBeTruthy();

    const editors = screen.getAllByTestId("monaco-inspector-mock");
    expect(editors[editors.length - 1].textContent).toBe(compactJson);

    // Switch response pane to Headers, then press Ctrl+2 -> returns to JSON raw without crashing/sync format
    fireEvent.click(screen.getAllByRole("button", { name: /^Headers$/i })[1]);
    expect(screen.queryByRole("button", { name: "Format JSON" })).toBeNull();

    fireEvent.keyDown(window, { key: "2", code: "Digit2", ctrlKey: true });
    expect(screen.getByRole("button", { name: "Format JSON" })).toBeTruthy();

    // Clicking Format JSON formats asynchronously
    fireEvent.click(screen.getByRole("button", { name: "Format JSON" }));
    await waitFor(() => {
      const updated = screen.getAllByTestId("monaco-inspector-mock");
      expect(updated[updated.length - 1].textContent).toContain('\n  "payload":');
    });
  });

  it("formats medium JSON (> 128 KiB <= 512 KiB) asynchronously after main-thread yield ([PERF-04])", async () => {
    const mediumCompact = JSON.stringify({ medium: "y".repeat(150 * 1024) });
    const mediumDetail = makeDetail(
      {
        responseBodyText: mediumCompact,
        responseBodyBase64: "",
      },
      {
        id: 802,
        contentType: "application/json",
        bodySize: mediumCompact.length,
      }
    );

    renderInspector({ detail: mediumDetail });

    await waitFor(() => {
      const updated = screen.getAllByTestId("monaco-inspector-mock");
      expect(updated[updated.length - 1].textContent).toContain('\n  "medium":');
    });
  });
});
