import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_BACKEND_FILTER_CONFIG,
  DEFAULT_TLS_BYPASS_RULES,
} from "./filterEngine";
import { BrowserPreviewEngine } from "./previewEngine";
import {
  DEFAULT_BREAKPOINT_CONFIG,
  DEFAULT_UPSTREAM_TIMEOUT_CONFIG,
  type SessionDetail,
} from "../types/proxy";

function makeWsSessionDetail(id: number, wsOpen: boolean): SessionDetail {
  return {
    summary: {
      id,
      status: 101,
      protocol: "WSS",
      scheme: "wss",
      method: "GET",
      host: "ws.example.test",
      path: "/socket",
      url: "wss://ws.example.test/socket",
      contentType: "websocket",
      bodySize: 0,
      durationMs: 25,
      timestamp: "2026-12-06T12:00:00.000Z",
      isMocked: false,
      wsOpen,
    },
    requestHeaders: [{ name: "Upgrade", value: "websocket" }],
    responseHeaders: [{ name: "Upgrade", value: "websocket" }],
    requestBodyBase64: "",
    responseBodyBase64: "",
    requestBodyText: null,
    responseBodyText: null,
    clientAddr: "127.0.0.1:50500",
    websocketFrames: [],
  };
}

describe("BrowserPreviewEngine", () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("manages proxy lifecycle, port validation, and bind configuration modes", () => {
    const engine = new BrowserPreviewEngine();
    const statuses: ReturnType<BrowserPreviewEngine["getStatus"]>[] = [];
    const unsub = engine.subscribeStatus((st) => statuses.push(st));

    expect(engine.getStatus().port).toBe(8888);
    expect(engine.getStatus().running).toBe(true);

    expect(() => engine.setPort(0)).toThrow();
    expect(() => engine.setPort(70_000)).toThrow();
    expect(() => engine.setPort(8080.5)).toThrow();
    expect(engine.setPort(9090).port).toBe(9090);

    expect(() => engine.setBindConfiguration("specific", null, true)).toThrow();

    const specific = engine.setBindConfiguration("specific", "192.168.1.45", false);
    expect(specific.bindMode).toBe("specific");
    expect(specific.boundIps).toEqual(["192.168.1.45"]);
    expect(specific.allowRemote).toBe(true);

    const stopped = engine.setRunning(false);
    expect(stopped.running).toBe(false);
    expect(stopped.systemProxyEnabled).toBe(false);

    const restarted = engine.setRunning(true, "0.0.0.0", 9191);
    expect(restarted.running).toBe(true);
    expect(restarted.bindMode).toBe("all");
    expect(restarted.port).toBe(9191);
    expect(restarted.systemProxyEnabled).toBe(true);

    expect(engine.setAutoSystemProxy(false).autoSystemProxy).toBe(false);
    expect(engine.setSystemProxy(false).systemProxyEnabled).toBe(false);
    expect(statuses.length).toBeGreaterThanOrEqual(5);

    unsub();
  });

  it("supports session import, annotation updates, retention FIFO eviction, deletion, and clear", () => {
    const engine = new BrowserPreviewEngine();
    engine.clear();
    const batches: number[][] = [];
    const unsubBatch = engine.subscribe((items) =>
      batches.push(items.map((i) => i.id))
    );

    const imported = engine.importPreviewText(
      JSON.stringify([
        makeWsSessionDetail(10, true),
        makeWsSessionDetail(11, false),
        makeWsSessionDetail(12, true),
      ])
    );
    expect(imported).toHaveLength(3);
    expect(engine.getSummaries()).toHaveLength(3);

    const firstId = imported[0].id;
    const secondId = imported[1].id;
    const detail = engine.getDetail(firstId);
    expect(detail?.summary.host).toBe("ws.example.test");

    const annotated = engine.updateAnnotations(
      [firstId],
      "  reproduced bug  ",
      "rose"
    );
    expect(annotated[0].comment).toBe("reproduced bug");
    expect(annotated[0].markedColor).toBe("rose");
    expect(batches.some((b) => b.includes(firstId))).toBe(true);

    engine.setSessionRetentionLimit(2);
    expect(engine.getSummaries()).toHaveLength(2);
    expect(engine.getDetail(firstId)).toBeNull();
    expect(engine.getMemoryStorageStats()).toMatchObject({
      ramSessions: 2,
      archivedSessions: 1,
      sessionRetentionLimit: 2,
    });

    expect(engine.deleteMany([secondId])).toBe(1);
    expect(engine.getSummaries()).toHaveLength(1);

    expect(engine.setClearDbOnExit(true)).toBe(true);
    expect(engine.getClearDbOnExit()).toBe(true);

    engine.clear();
    expect(engine.getSummaries()).toHaveLength(0);
    expect(engine.getMemoryStorageStats().ramSessions).toBe(0);

    unsubBatch();
  });

  it("normalizes backend filters, resets TLS bypass defaults, and validates remap/throttle/upstream configs", () => {
    const engine = new BrowserPreviewEngine();
    const updatedCfg = engine.updateFilterBackendConfig({
      ...structuredClone(DEFAULT_BACKEND_FILTER_CONFIG),
      noiseThresholds: {
        hide304NotModified: true,
        hideOptionsPreflight: true,
        hideConnectTunnels: false,
        hideCss: false,
        hideImages: true,
        hideFonts: false,
        hideJs: false,
        minBodySizeBytes: 128,
        maxBodySizeBytes: null,
        timeHeatWarningMs: 500,
        onlySlowRequests: true,
      },
    });
    expect(updatedCfg.noiseThresholds?.hideImages).toBe(true);
    expect(engine.getFilterBackendConfig().noiseThresholds?.minBodySizeBytes).toBe(
      128
    );

    const resetTls = engine.resetTlsBypassRulesToRecommended();
    expect(resetTls.tlsBypassEnabled).toBe(true);
    expect(resetTls.tlsBypassRules).toEqual(DEFAULT_TLS_BYPASS_RULES);

    expect(() =>
      engine.updateHostRemapRules([
        {
          id: "bad-1",
          enabled: true,
          sourcePattern: "*",
          targetHost: "127.0.0.1",
          targetPort: null,
          preserveHostHeader: true,
          comment: "",
        },
      ])
    ).toThrow();

    const remapped = engine.updateHostRemapRules([
      {
        id: "r-1",
        enabled: true,
        sourcePattern: "api.prod.example",
        targetHost: "127.0.0.1",
        targetPort: 8443,
        preserveHostHeader: false,
        comment: "local",
      },
    ]);
    expect(remapped).toHaveLength(1);
    expect(remapped[0].targetHost).toBe("127.0.0.1");

    const throttle = engine.setThrottleConfig({
      preset: "custom",
      latencyMs: 120,
      downloadKbps: 2048,
      uploadKbps: 1024,
    });
    expect(throttle.preset).toBe("custom");
    expect(throttle.latencyMs).toBe(120);

    const upstream = engine.setUpstreamProxyConfig({
      enabled: true,
      protocol: "http",
      host: "corp-proxy.local",
      port: 3128,
      username: "alice",
      password: "secret",
      hasPassword: true,
      bypassList: ["localhost", "127.0.0.1"],
    });
    expect(upstream.enabled).toBe(true);
    expect(upstream.hasPassword).toBe(true);

    const timeouts = engine.setUpstreamTimeouts({
      ...DEFAULT_UPSTREAM_TIMEOUT_CONFIG,
      connectTimeoutSec: 15,
    });
    expect(timeouts.connectTimeoutSec).toBe(15);

    expect(engine.getNetworkInterfaces(false).map((n) => n.kind)).toEqual([
      "wifi",
      "ethernet",
    ]);
    expect(engine.getNetworkInterfaces(true).length).toBeGreaterThan(2);
  });

  it("handles WebSocket frame injection and HAR/JSON session export roundtrips", async () => {
    const engine = new BrowserPreviewEngine();
    const [openWs, closedWs] = engine.importPreviewText(
      JSON.stringify([
        makeWsSessionDetail(1, true),
        makeWsSessionDetail(2, false),
      ])
    );

    const textFrame = engine.injectWebSocketFrame(
      openWs.id,
      "server",
      "text",
      '{"ping":1}'
    );
    expect(textFrame.direction).toBe("outbound");
    expect(textFrame.injected).toBe(true);
    expect(textFrame.byteLength).toBe(10);

    const binFrame = engine.injectWebSocketFrame(
      openWs.id,
      "client",
      "binary",
      "0a 1b"
    );
    expect(binFrame.direction).toBe("inbound");
    expect(binFrame.byteLength).toBe(2);
    expect(binFrame.payloadPreview).toContain("0a1b");

    expect(() =>
      engine.injectWebSocketFrame(closedWs.id, "server", "text", "hi")
    ).toThrow();
    expect(() =>
      engine.injectWebSocketFrame(999_999, "server", "text", "hi")
    ).toThrow();

    let capturedBlob: Blob | null = null;
    vi.spyOn(URL, "createObjectURL").mockImplementation((blob: Blob | MediaSource) => {
      capturedBlob = blob as Blob;
      return "blob:mock-export";
    });
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});

    const exportedCount = engine.exportPreviewSessions(
      [openWs.id],
      "har",
      "capture.har"
    );
    expect(exportedCount).toBe(1);
    expect(capturedBlob).not.toBeNull();

    const exportedText = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result ?? ""));
      reader.onerror = () => reject(reader.error);
      reader.readAsText(capturedBlob!);
    });
    const engine2 = new BrowserPreviewEngine();
    const reimported = engine2.importPreviewText(exportedText);
    expect(reimported).toHaveLength(1);
    expect(reimported[0].host).toBe("ws.example.test");
  });

  it("simulates live session flow and resolves parked request breakpoints", async () => {
    const engine = new BrowserPreviewEngine();
    const observedBatches: number[] = [];
    const unsubBatch = engine.subscribe((batch) =>
      observedBatches.push(batch.length)
    );

    const completed = await engine.simulateLiveSessionFlow();
    expect(completed.summary.id).toBeGreaterThan(0);
    expect(observedBatches.length).toBeGreaterThanOrEqual(1);
    expect(engine.getDetail(completed.summary.id)).not.toBeNull();

    engine.updateBreakpointConfig({
      ...structuredClone(DEFAULT_BREAKPOINT_CONFIG),
      breakBeforeRequest: true,
    });

    const parkedIds: string[] = [];
    const unsubBp = engine.subscribeBreakpoints((items) => {
      if (items[0]) parkedIds.push(items[0].breakpointId);
    });

    const abortedFlowPromise = engine.simulateLiveSessionFlow();
    await vi.waitFor(() => {
      expect(engine.listPausedBreakpoints()).toHaveLength(1);
    });

    const paused = engine.listPausedBreakpoints();
    expect(parkedIds.length).toBeGreaterThanOrEqual(1);
    const resolved = engine.resolveBreakpoint({
      breakpointId: paused[0].breakpointId,
      action: "abort",
    });
    expect(resolved).toBe(true);
    expect(engine.resolveBreakpoint({ breakpointId: "missing", action: "continue" })).toBe(
      false
    );

    const abortedDetail = await abortedFlowPromise;
    expect(abortedDetail.summary.status).toBe(502);
    expect(abortedDetail.summary.breakpointModified).toBe(true);

    unsubBp();
    unsubBatch();
  });

  it("emits subscribeRemoved on eviction, deleteMany, and clear while capping evicted archive at 5000", () => {
    const engine = new BrowserPreviewEngine();
    engine.clear();

    const removedBatches: number[][] = [];
    const unsubRemoved = engine.subscribeRemoved((ids) =>
      removedBatches.push(ids)
    );

    const details = Array.from({ length: 5005 }, (_, i) =>
      makeWsSessionDetail(1000 + i, false)
    );
    engine.importPreviewText(JSON.stringify(details));
    engine.setSessionRetentionLimit(2);

    expect(engine.getSummaries()).toHaveLength(2);
    expect(engine.getMemoryStorageStats().archivedSessions).toBe(5000);
    expect(removedBatches.length).toBeGreaterThanOrEqual(1);
    expect(removedBatches[0]).toHaveLength(5003);

    removedBatches.length = 0;
    const remainingIds = engine.getSummaries().map((s) => s.id);
    expect(engine.deleteMany([remainingIds[0]])).toBe(1);
    expect(removedBatches).toEqual([[remainingIds[0]]]);

    removedBatches.length = 0;
    engine.clear();
    expect(removedBatches).toEqual([[remainingIds[1]]]);

    unsubRemoved();
  });
});
