import React from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionDetail, SessionSummary } from "../types/proxy";

let popoverStyleEl: HTMLStyleElement | null = null;

beforeAll(() => {
  // jsdom 29 applies `[popover]:not(:popover-open) { display: none }` without implementing showPopover()
  popoverStyleEl = document.createElement("style");
  popoverStyleEl.textContent =
    '[popover][data-open="true"] { display: flex !important; }';
  document.head.appendChild(popoverStyleEl);

  // jsdom does not lay out elements, so provide stable client dimensions for @tanstack/react-virtual
  Object.defineProperty(HTMLElement.prototype, "clientWidth", {
    configurable: true,
    value: 340,
  });
  Object.defineProperty(HTMLElement.prototype, "clientHeight", {
    configurable: true,
    value: 280,
  });
  Object.defineProperty(HTMLElement.prototype, "offsetHeight", {
    configurable: true,
    value: 280,
  });
  Element.prototype.getBoundingClientRect = function getBoundingClientRect() {
    return {
      x: 0,
      y: 0,
      top: 0,
      left: 0,
      right: 340,
      bottom: 280,
      width: 340,
      height: 280,
      toJSON: () => ({}),
    };
  };
});

afterAll(() => {
  popoverStyleEl?.remove();
  popoverStyleEl = null;
});

const { mockBridgeEnv } = await vi.hoisted(async () => {
  const { createStatefulMockProxyBridge } = await import(
    "../test/mockProxyBridge"
  );
  return { mockBridgeEnv: createStatefulMockProxyBridge() };
});

vi.mock("../lib/monaco", () => ({
  FLUX_MONACO_THEME: "fluxproxy-active",
  getMonacoThemeName: () => "fluxproxy-active",
  syncMonacoTheme: vi.fn(),
}));

vi.mock("@monaco-editor/react", () => ({
  default: () => <div data-testid="monaco-editor-mock" />,
  DiffEditor: ({
    original,
    modified,
    options,
  }: {
    original?: string;
    modified?: string;
    options?: { renderSideBySide?: boolean };
  }) => (
    <div
      data-testid="monaco-diff-editor-mock"
      data-side-by-side={String(Boolean(options?.renderSideBySide))}
      data-orig-len={String(original?.length ?? 0)}
      data-mod-len={String(modified?.length ?? 0)}
    />
  ),
}));

vi.mock("../lib/tauriBridge", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/tauriBridge")>();
  return {
    ...actual,
    isTauriRuntime: () => false,
    proxyBridge: mockBridgeEnv.bridge,
  };
});

import { SessionDiffView } from "./SessionDiffView";
import { SessionDiffWorkspace } from "./workspaces/SessionDiffWorkspace";
import { useProxyStore } from "../stores/proxyStore";
import { useFilterStore } from "../stores/filterStore";
import { DEFAULT_BACKEND_FILTER_CONFIG, DEFAULT_HOST_LIST_FILTER_CONFIG, DEFAULT_NOISE_THRESHOLDS } from "../lib/filterEngine";

function makeSummary(
  id: number,
  overrides: Partial<SessionSummary> = {}
): SessionSummary {
  return {
    id,
    status: id % 10 === 0 ? 500 : 200,
    protocol: "HTTPS/2",
    scheme: "https",
    method: id % 2 === 0 ? "POST" : "GET",
    host: `svc-${id % 25}.fluxproxy.dev`,
    path: `/v1/orders/${id}`,
    url: `https://svc-${id % 25}.fluxproxy.dev/v1/orders/${id}`,
    contentType: "application/json",
    bodySize: 256,
    durationMs: 18,
    timestamp: "2026-12-01T10:00:00.000Z",
    isMocked: false,
    ...overrides,
  };
}

function makeDetail(
  id: number,
  overrides: Partial<SessionSummary> = {}
): SessionDetail {
  return {
    summary: makeSummary(id, overrides),
    requestHeaders: [{ name: "Content-Type", value: "application/json" }],
    responseHeaders: [{ name: "Content-Type", value: "application/json" }],
    requestBodyBase64: "",
    responseBodyBase64: "",
    requestBodyText: `{"req":${id}}`,
    responseBodyText: `{"b":${id},"a":1}`,
    clientAddr: "127.0.0.1:51000",
    websocketFrames: [],
  };
}

function resetStores(): void {
  mockBridgeEnv.reset();
  useProxyStore.setState({
    sessions: [],
    sessionIndexById: new Map(),
    markedSessionsCount: 0,
    selectedId: null,
    selectedIds: [],
    selectedDetail: null,
    diffLeftDetail: null,
    diffRightDetail: null,
  });
  useFilterStore.setState({
    filterQuery: "",
    useRegex: false,
    quickCategory: "all",
    matrixEnabled: false,
    filterRules: [],
    thresholds: { ...DEFAULT_NOISE_THRESHOLDS },
    hostListFilter: { ...DEFAULT_HOST_LIST_FILTER_CONFIG },
    backendFilterConfig: structuredClone(DEFAULT_BACKEND_FILTER_CONFIG),
  });
}

describe("Stage 52 [PERF-01] & [SEC-07] SessionDiffView / SessionDiffWorkspace", () => {
  beforeEach(() => {
    resetStores();
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it("replaces native <select> with a virtualized searchable combobox over 10,000 sessions", () => {
    const tenThousand = Array.from({ length: 10_000 }, (_, i) =>
      makeSummary(i + 1)
    );
    const onSelectPair = vi.fn();

    const { container } = render(
      <SessionDiffView
        leftDetail={makeDetail(1)}
        rightDetail={makeDetail(2)}
        sessions={tenThousand}
        resolvedTheme="dark"
        onSelectPair={onSelectPair}
        onSwapPair={vi.fn()}
      />
    );

    // Zero native <select>/<option> nodes and zero listbox options mounted while closed
    expect(container.querySelectorAll("select")).toHaveLength(0);
    expect(container.querySelectorAll("option")).toHaveLength(0);
    expect(screen.queryAllByRole("option")).toHaveLength(0);

    const triggerA = screen.getByRole("button", {
      name: "Выбрать сессию A для сравнения",
    });
    fireEvent.click(triggerA);

    // Virtualizer renders only a bounded viewport slice of the 10,000 sessions
    const renderedOptions = screen.getAllByRole("option");
    expect(renderedOptions.length).toBeGreaterThan(0);
    expect(renderedOptions.length).toBeLessThan(40);
    expect(screen.getByText("10,000 / 10,000")).toBeTruthy();

    // Filter across all 10,000 sessions via combobox search input
    const searchInput = screen.getByRole("combobox", {
      name: "Поиск сессии A",
    });
    fireEvent.change(searchInput, { target: { value: "#9876" } });
    expect(screen.getByText("1 / 10,000")).toBeTruthy();
    const filteredOptions = screen.getAllByRole("option");
    expect(filteredOptions).toHaveLength(1);
    expect(filteredOptions[0].getAttribute("data-session-option")).toBe("9876");

    // Select via Enter and confirm focus returns to trigger
    fireEvent.keyDown(searchInput, { key: "Enter" });
    expect(onSelectPair).toHaveBeenCalledWith(9876, 2);
    expect(screen.queryAllByRole("option")).toHaveLength(0);
    expect(document.activeElement).toBe(triggerA);

    // Re-open and dismiss with Escape
    fireEvent.click(triggerA);
    const searchReopened = screen.getByRole("combobox", {
      name: "Поиск сессии A",
    });
    fireEvent.keyDown(searchReopened, { key: "Escape" });
    expect(screen.queryAllByRole("option")).toHaveLength(0);
    expect(document.activeElement).toBe(triggerA);
  });

  it("unmounts SessionDiffView when !isActive while preserving diff pair and view preferences", async () => {
    const s1 = makeDetail(101);
    const s2 = makeDetail(102);
    useProxyStore.getState().setSessions([s1.summary, s2.summary]);
    mockBridgeEnv.state.details.set(101, s1);
    mockBridgeEnv.state.details.set(102, s2);
    mockBridgeEnv.bridge.getSessionDetail.mockImplementation(async (id: number) => {
      return mockBridgeEnv.state.details.get(id) ?? null;
    });

    const Harness: React.FC<{ isActive: boolean }> = ({ isActive }) => {
      const [pairIds, setPairIds] = React.useState<[number, number] | null>([
        101, 102,
      ]);
      return (
        <SessionDiffWorkspace
          isActive={isActive}
          visited={true}
          diffTabPairIds={pairIds}
          setDiffTabPairIds={setPairIds}
          onBackToTraffic={vi.fn()}
          onSelectPair={(l, r) => setPairIds([l, r])}
          onSwapPair={() => setPairIds((p) => (p ? [p[1], p[0]] : p))}
          onAnnotateSession={vi.fn()}
          onNotify={vi.fn()}
        />
      );
    };

    const { rerender, container } = render(<Harness isActive={true} />);

    await waitFor(() => {
      expect(screen.getByTestId("monaco-diff-editor-mock")).toBeTruthy();
    });

    // Mutate diff view preferences before leaving tab
    fireEvent.click(screen.getByRole("button", { name: /Headers/i }));
    const sortKeysBtn = screen.getByRole("button", { name: /Sort Keys/i });
    fireEvent.click(sortKeysBtn);
    expect(sortKeysBtn.getAttribute("aria-pressed")).toBe("false");

    // Deactivating tab unmounts SessionDiffView completely (0 DOM nodes)
    rerender(<Harness isActive={false} />);
    expect(container.innerHTML).toBe("");
    expect(screen.queryByTestId("monaco-diff-editor-mock")).toBeNull();

    // Live capture batches while inactive do not mount or throw
    act(() => {
      useProxyStore
        .getState()
        .mergeSessionBatch([makeSummary(103), makeSummary(104)], 10_000);
    });
    expect(container.innerHTML).toBe("");

    // Reactivating restores pair and preserved view preferences
    rerender(<Harness isActive={true} />);
    await waitFor(() => {
      expect(screen.getByTestId("monaco-diff-editor-mock")).toBeTruthy();
    });
    expect(
      screen.getByRole("button", { name: /Sort Keys/i }).getAttribute("aria-pressed")
    ).toBe("false");
    expect(
      screen.getByRole("button", { name: "Выбрать сессию A для сравнения" }).textContent
    ).toContain("#101");
  });

  it("sanitizes markedColor before applying inline boxShadow on SessionEndpointPill [SEC-07]", () => {
    render(
      <SessionDiffView
        leftDetail={makeDetail(1, { markedColor: "#ef4444" })}
        rightDetail={makeDetail(2, {
          markedColor: "red; background-image: url(javascript:alert(1))",
        })}
        resolvedTheme="dark"
        onSwapPair={vi.fn()}
      />
    );

    const badgeA = screen.getByText("A");
    const badgeB = screen.getByText("B");
    expect(badgeA.style.boxShadow).toBe("0 0 0 2px #ef4444");
    expect(badgeB.style.boxShadow).toBe("");
  });

  it("displays unloaded offloaded body banner and hydrates via loadSessionBody on click", async () => {
    mockBridgeEnv.bridge.loadSessionBody.mockImplementation(
      async (id: number, isResponse: boolean) => ({
        id,
        isResponse,
        bodyBase64: "",
        bodyText: JSON.stringify({ loaded: id }),
        bodySize: 13,
      })
    );

    const leftOffloaded: SessionDetail = {
      ...makeDetail(201),
      responseBodyText: null,
      responseBodyBase64: "",
      bodyOffloaded: true,
    };
    const rightOffloaded: SessionDetail = {
      ...makeDetail(202),
      responseBodyText: null,
      responseBodyBase64: "",
      bodyOffloaded: true,
    };

    render(
      <SessionDiffView
        leftDetail={leftOffloaded}
        rightDetail={rightOffloaded}
        resolvedTheme="dark"
        onSwapPair={vi.fn()}
      />
    );

    const banner = await screen.findByTestId("diff-offloaded-banner");
    expect(banner.textContent).toContain("выгружена в SQLite");

    fireEvent.click(screen.getByRole("button", { name: "Догрузить тела" }));

    await waitFor(() => {
      expect(mockBridgeEnv.bridge.loadSessionBody).toHaveBeenCalledWith(
        201,
        true
      );
      expect(mockBridgeEnv.bridge.loadSessionBody).toHaveBeenCalledWith(
        202,
        true
      );
    });

    await waitFor(() => {
      expect(screen.queryByTestId("diff-offloaded-banner")).toBeNull();
    });
  });
});
