import React from "react";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  MAX_MONACO_RENDER_BYTES,
  MONACO_MODEL_PATHS,
} from "../lib/monacoLimits";
import { requestFromSessionDetail } from "../lib/codeGenerators";
import type { AutoResponderRule, SessionDetail } from "../types/proxy";
import { ContextMenuProvider } from "./ui/ContextMenu";

const {
  monacoMountSpy,
  monacoUnmountSpy,
  mockExecuteComposedRequest,
  mockLoadSessionBody,
  mockLoadMonacoRuntime,
} = vi.hoisted(() => ({
  monacoMountSpy: vi.fn<(path: string) => void>(),
  monacoUnmountSpy: vi.fn<(path: string) => void>(),
  mockExecuteComposedRequest: vi.fn(),
  mockLoadSessionBody: vi.fn(),
  mockLoadMonacoRuntime: vi.fn(async () => undefined),
}));

vi.mock("../lib/monaco", () => ({
  FLUX_MONACO_THEME: "fluxproxy-active",
  getMonacoThemeName: () => "fluxproxy-active",
  syncMonacoTheme: vi.fn(),
  loadMonacoRuntime: mockLoadMonacoRuntime,
}));

vi.mock("@monaco-editor/react", () => ({
  default: function MockMonacoEditor({
    value,
    language,
    path,
    onChange,
  }: {
    value?: string;
    language?: string;
    path?: string;
    onChange?: (val: string) => void;
  }) {
    React.useEffect(() => {
      const modelPath = path ?? "";
      monacoMountSpy(modelPath);
      return () => {
        monacoUnmountSpy(modelPath);
      };
    }, [path]);

    return (
      <div
        data-testid="monaco-editor-mock"
        data-path={path ?? ""}
        data-language={language ?? ""}
        onClick={() => onChange?.(value ?? "")}
      >
        {value ?? ""}
      </div>
    );
  },
}));

vi.mock("../lib/tauriBridge", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/tauriBridge")>();
  return {
    ...actual,
    isTauriRuntime: () => false,
    proxyBridge: {
      ...actual.proxyBridge,
      executeComposedRequest: mockExecuteComposedRequest,
      cancelComposedRequest: vi.fn(async () => true),
      loadSessionBody: mockLoadSessionBody,
    },
  };
});

import { SafeMonacoEditor } from "./SafeMonacoEditor";
import { CodeSnippetModal } from "./CodeSnippetModal";
import { ComposerPanel } from "./ComposerPanel";
import { AutoResponderPanel } from "./AutoResponderPanel";
import { ScriptingPanel } from "./ScriptingPanel";

beforeAll(() => {
  HTMLDialogElement.prototype.showModal = function showModal() {
    this.open = true;
    this.setAttribute("open", "");
  };
  HTMLDialogElement.prototype.close = function close() {
    this.open = false;
    this.removeAttribute("open");
    this.dispatchEvent(new Event("close"));
  };
  if (typeof window.ResizeObserver === "undefined") {
    window.ResizeObserver = class ResizeObserver {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
  }
});

describe("<SafeMonacoEditor> & Consumer Isolation ([CONC-07])", () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
    window.localStorage.clear();
  });

  it("skips loadMonacoRuntime when initially oversized and loads runtime lazily on first normal mount", async () => {
    const { rerender } = render(
      <SafeMonacoEditor
        path="inmemory://fluxproxy/test/lazy-check.json"
        language="json"
        value=""
        declaredSizeBytes={MAX_MONACO_RENDER_BYTES + 1}
        payloadLabel="большой JSON"
      />
    );

    expect(screen.queryByTestId("monaco-editor-mock")).toBeNull();
    expect(screen.getByTestId("monaco-size-guard-notice")).toBeTruthy();
    expect(mockLoadMonacoRuntime).not.toHaveBeenCalled();

    rerender(
      <SafeMonacoEditor
        path="inmemory://fluxproxy/test/lazy-check.json"
        language="json"
        value='{"lazy":true}'
      />
    );

    const editorEl = await screen.findByTestId("monaco-editor-mock");
    expect(editorEl.textContent).toBe('{"lazy":true}');
    expect(mockLoadMonacoRuntime).toHaveBeenCalledTimes(1);
  });

  it("passes stable model path below 2 MiB and switches to MonacoSizeGuardNotice when value or declaredSizeBytes exceeds MAX_MONACO_RENDER_BYTES", async () => {
    const onOpenHexViewer = vi.fn();
    const onSaveToDisk = vi.fn();

    const { rerender } = render(
      <SafeMonacoEditor
        path="inmemory://fluxproxy/test/unit.json"
        language="json"
        value='{"ok":true}'
        payloadLabel="тестовый JSON"
        onOpenHexViewer={onOpenHexViewer}
        onSaveToDisk={onSaveToDisk}
      />
    );

    const editorEl = await screen.findByTestId("monaco-editor-mock");
    expect(editorEl.getAttribute("data-path")).toBe(
      "inmemory://fluxproxy/test/unit.json"
    );
    expect(editorEl.textContent).toBe('{"ok":true}');

    // declaredSizeBytes > 2 MiB trips size guard even with a small placeholder value
    rerender(
      <SafeMonacoEditor
        path="inmemory://fluxproxy/test/unit.json"
        language="json"
        value=""
        declaredSizeBytes={MAX_MONACO_RENDER_BYTES + 1}
        payloadLabel="тестовый JSON"
        onOpenHexViewer={onOpenHexViewer}
        onSaveToDisk={onSaveToDisk}
      />
    );

    expect(screen.queryByTestId("monaco-editor-mock")).toBeNull();
    expect(screen.getByTestId("monaco-size-guard-notice")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /Открыть в HexViewer/i }));
    expect(onOpenHexViewer).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: /Сохранить тело на диск/i }));
    expect(onSaveToDisk).toHaveBeenCalledTimes(1);

    // Inline UTF-8 value > 2 MiB also triggers guard
    const largeValue = "a".repeat(MAX_MONACO_RENDER_BYTES + 64);
    rerender(
      <SafeMonacoEditor
        path="inmemory://fluxproxy/test/unit.json"
        language="plaintext"
        value={largeValue}
        payloadLabel="большой текст"
      />
    );
    expect(screen.queryByTestId("monaco-editor-mock")).toBeNull();
    expect(screen.getByTestId("monaco-size-guard-notice")).toBeTruthy();
  });

  it("supports custom fallback ReactNode when oversized", () => {
    render(
      <SafeMonacoEditor
        path="inmemory://fluxproxy/test/custom.json"
        value="short"
        declaredSizeBytes={MAX_MONACO_RENDER_BYTES + 512}
        fallback={<div data-testid="custom-oversize-fallback">Too Large</div>}
      />
    );

    expect(screen.queryByTestId("monaco-editor-mock")).toBeNull();
    expect(screen.queryByTestId("monaco-size-guard-notice")).toBeNull();
    expect(screen.getByTestId("custom-oversize-fallback").textContent).toBe(
      "Too Large"
    );
  });

  it("requestFromSessionDetail skips decoding empty offloaded request bodies and preserves offloaded metadata", () => {
    const offloadedDetail: SessionDetail = {
      summary: {
        id: 77,
        status: 200,
        protocol: "HTTPS/1.1",
        scheme: "https",
        method: "POST",
        host: "upload.example.com",
        path: "/v1/blob",
        url: "https://upload.example.com/v1/blob",
        contentType: "application/json",
        bodySize: 64,
        requestSize: 3 * 1024 * 1024,
        durationMs: 120,
        timestamp: "2026-12-02T12:00:00Z",
        isMocked: false,
      },
      requestHeaders: [{ name: "Content-Type", value: "application/octet-stream" }],
      responseHeaders: [{ name: "Content-Type", value: "application/json" }],
      requestBodyBase64: "",
      responseBodyBase64: "",
      requestBodyText: null,
      responseBodyText: '{"accepted":true}',
      requestBodyOffloaded: true,
      clientAddr: "127.0.0.1:50001",
      websocketFrames: [],
    };

    const req = requestFromSessionDetail(offloadedDetail);
    expect(req.body).toBe("");
    expect(req.bodyOffloaded).toBe(true);
    expect(req.offloadedBodySizeBytes).toBe(3 * 1024 * 1024);
  });

  it("CodeSnippetModal renders with MONACO_MODEL_PATHS.codeSnippet and shows offloaded badge without hydrating body", () => {
    render(
      <CodeSnippetModal
        open={true}
        resolvedTheme="dark"
        onClose={vi.fn()}
        request={{
          method: "POST",
          url: "https://upload.example.com/v1/blob",
          headers: [{ name: "Content-Type", value: "application/octet-stream" }],
          body: "",
          bodyOffloaded: true,
          offloadedBodySizeBytes: 4 * 1024 * 1024,
        }}
      />
    );

    const editorEl = screen.getByTestId("monaco-editor-mock");
    expect(editorEl.getAttribute("data-path")).toBe(
      MONACO_MODEL_PATHS.codeSnippet
    );
    expect(mockLoadSessionBody).not.toHaveBeenCalled();
    expect(
      screen.getByText(/Offloaded-тело запроса .* не загружается в сниппет/i)
    ).toBeTruthy();
  });

  it("ComposerPanel assigns stable request/response paths and guards responses > 2 MiB", async () => {
    const oversizedDetail: SessionDetail = {
      summary: {
        id: 88,
        status: 200,
        protocol: "HTTPS/1.1",
        scheme: "https",
        method: "GET",
        host: "api.example.com",
        path: "/v1/huge",
        url: "https://api.example.com/v1/huge",
        contentType: "application/json",
        bodySize: MAX_MONACO_RENDER_BYTES + 128,
        durationMs: 32,
        timestamp: "12:00:02.000",
        isMocked: false,
      },
      requestHeaders: [],
      responseHeaders: [{ name: "Content-Type", value: "application/json" }],
      requestBodyBase64: "",
      responseBodyBase64: "",
      requestBodyText: null,
      responseBodyText: "",
      clientAddr: "127.0.0.1:50002",
      websocketFrames: [],
    };
    mockExecuteComposedRequest.mockResolvedValueOnce(oversizedDetail);

    render(
      <ComposerPanel
        draftRequest={{
          method: "POST",
          url: "https://api.example.com/v1/huge",
          headers: [],
          body: '{"hello":"world"}',
          followRedirects: true,
        }}
        resolvedTheme="dark"
        onLoadSessionIntoComposer={vi.fn()}
        onSessionCreated={vi.fn()}
      />
    );

    const reqEditor = screen.getByTestId("monaco-editor-mock");
    expect(reqEditor.getAttribute("data-path")).toBe(
      MONACO_MODEL_PATHS.composerRequestBody
    );

    fireEvent.click(screen.getByRole("button", { name: "Execute" }));

    await waitFor(() => {
      expect(mockExecuteComposedRequest).toHaveBeenCalledTimes(1);
    });

    // Request editor stays mounted with composerRequestBody while response pane hits size guard notice
    const remainingEditors = screen.getAllByTestId("monaco-editor-mock");
    expect(remainingEditors).toHaveLength(1);
    expect(remainingEditors[0].getAttribute("data-path")).toBe(
      MONACO_MODEL_PATHS.composerRequestBody
    );
    expect(screen.getByTestId("monaco-size-guard-notice")).toBeTruthy();
  });

  it("AutoResponderPanel syncs selectedRuleId once rules hydrate from empty array", () => {
    const rule1: AutoResponderRule = {
      id: "rule-hydrated-1",
      enabled: true,
      name: "Hydrated Mock Rule",
      matchTarget: "urlContains",
      pattern: "/api/hydrated",
      methodFilter: "ANY",
      headerName: null,
      action: "mockResponse",
      statusCode: 200,
      latencyMs: 0,
      responseHeaders: [{ name: "Content-Type", value: "application/json" }],
      responseBody: '{"hydrated":true}',
    };

    const { rerender } = render(
      <ContextMenuProvider>
        <AutoResponderPanel
          rules={[]}
          resolvedTheme="dark"
          onUpsertRule={vi.fn(async () => {})}
          onDeleteRule={vi.fn(async () => {})}
        />
      </ContextMenuProvider>
    );

    expect(screen.queryByTestId("monaco-editor-mock")).toBeNull();

    rerender(
      <ContextMenuProvider>
        <AutoResponderPanel
          rules={[rule1]}
          resolvedTheme="dark"
          onUpsertRule={vi.fn(async () => {})}
          onDeleteRule={vi.fn(async () => {})}
        />
      </ContextMenuProvider>
    );

    const editorEl = screen.getByTestId("monaco-editor-mock");
    expect(editorEl.textContent).toBe('{"hydrated":true}');
  });

  it("AutoResponderPanel uses stable MONACO_MODEL_PATHS.autoResponderBody without unmounting Monaco across rule switches", () => {
    const rule1: AutoResponderRule = {
      id: "rule-1",
      enabled: true,
      name: "First Mock Rule",
      matchTarget: "urlContains",
      pattern: "/api/one",
      methodFilter: "ANY",
      headerName: null,
      action: "mockResponse",
      statusCode: 200,
      latencyMs: 0,
      responseHeaders: [{ name: "Content-Type", value: "application/json" }],
      responseBody: '{"rule":1}',
    };
    const rule2: AutoResponderRule = {
      ...rule1,
      id: "rule-2",
      name: "Second Mock Rule",
      pattern: "/api/two",
      responseBody: '{"rule":2}',
    };

    render(
      <ContextMenuProvider>
        <AutoResponderPanel
          rules={[rule1, rule2]}
          resolvedTheme="dark"
          onUpsertRule={vi.fn(async () => {})}
          onDeleteRule={vi.fn(async () => {})}
        />
      </ContextMenuProvider>
    );

    const editorEl = screen.getByTestId("monaco-editor-mock");
    expect(editorEl.getAttribute("data-path")).toBe(
      MONACO_MODEL_PATHS.autoResponderBody
    );
    expect(editorEl.textContent).toBe('{"rule":1}');
    expect(monacoMountSpy).toHaveBeenCalledTimes(1);
    expect(monacoUnmountSpy).not.toHaveBeenCalled();

    fireEvent.click(screen.getByText("Second Mock Rule"));

    expect(screen.getByTestId("monaco-editor-mock").textContent).toBe(
      '{"rule":2}'
    );
    expect(monacoMountSpy).toHaveBeenCalledTimes(1);
    expect(monacoUnmountSpy).not.toHaveBeenCalled();
  });

  it("ScriptingPanel uses MONACO_MODEL_PATHS.pythonScript and guards oversized scripts > 2 MiB", () => {
    const baseProps = {
      enabled: false,
      activePresetId: null,
      status: null,
      logs: [],
      resolvedTheme: "dark" as const,
      isApplying: false,
      onChangeCode: vi.fn(),
      onSelectPreset: vi.fn(),
      onApplyScript: vi.fn(),
      onToggleEnabled: vi.fn(),
      onRefreshStatus: vi.fn(),
      onClearLogs: vi.fn(),
    };

    const { rerender } = render(
      <ContextMenuProvider>
        <ScriptingPanel code="def on_request(req): pass" {...baseProps} />
      </ContextMenuProvider>
    );

    const scriptEditor = screen.getByTestId("monaco-editor-mock");
    expect(scriptEditor.getAttribute("data-path")).toBe(
      MONACO_MODEL_PATHS.pythonScript
    );

    rerender(
      <ContextMenuProvider>
        <ScriptingPanel
          code={"x".repeat(MAX_MONACO_RENDER_BYTES + 256)}
          {...baseProps}
        />
      </ContextMenuProvider>
    );

    expect(screen.queryByTestId("monaco-editor-mock")).toBeNull();
    expect(screen.getByTestId("monaco-size-guard-notice")).toBeTruthy();
  });
});
