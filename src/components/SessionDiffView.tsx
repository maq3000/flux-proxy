import React, { useEffect, useMemo, useRef, useState } from "react";
import type { MonacoDiffEditor } from "@monaco-editor/react";
import {
  ArrowDownAz,
  ArrowLeft,
  ArrowLeftRight,
  BarChart2,
  Check,
  ChevronDown,
  ChevronUp,
  Columns2,
  Copy,
  Database,
  FilterX,
  GitCompareArrows,
  Maximize2,
  MessageSquarePlus,
  Rows2,
  WrapText,
  X,
} from "lucide-react";
import { useContextMenu } from "../hooks/useContextMenu";
import {
  buildSessionDiffHeaderContextMenu,
  copyTextToClipboard,
} from "../lib/contextMenuBuilders";
import { formatBytes, formatDuration } from "../lib/formatters";
import { getMonacoThemeName } from "../lib/monaco";
import {
  exceedsMonacoRenderLimit,
  getUtf8ByteLength,
  MONACO_MODEL_PATHS,
} from "../lib/monacoLimits";
import {
  buildSessionDiffBundle,
  sanitizeMarkedColor,
  type DiffNormalizationOptions,
} from "../lib/sessionDiff";
import { proxyBridge } from "../lib/tauriBridge";
import type {
  DiffTabId,
  SessionDetail,
  SessionSummary,
} from "../types/proxy";
import { SafeMonacoDiffEditor } from "./SafeMonacoDiffEditor";
import { MonacoSizeGuardNotice } from "./MonacoSizeGuardNotice";
import { SectionHeader } from "./ui/SectionHeader";
import { VirtualizedSessionSelector } from "./VirtualizedSessionSelector";

const HexViewer = React.lazy(() =>
  import("./HexViewer").then((m) => ({
    default: m.HexViewer,
  }))
);

export interface SessionDiffViewState {
  activeTab: DiffTabId;
  sortKeysAndHeaders: boolean;
  ignoreVolatileHeaders: boolean;
  sideBySide: boolean;
  wordWrap: "on" | "off";
}

const DIFF_TABS: { id: DiffTabId; label: string; hint: string }[] = [
  {
    id: "full",
    label: "Full HTTP",
    hint: "Полное сравнение запроса и ответа (заголовки, куки и тело)",
  },
  {
    id: "headers",
    label: "Headers",
    hint: "Построчный Diff заголовков Request и Response",
  },
  {
    id: "cookies",
    label: "Cookies & Auth",
    hint: "Построчное сравнение Cookie, Set-Cookie и декодированных JWT claims",
  },
  {
    id: "request",
    label: "Req Payload",
    hint: "Сравнение Query-параметров, форм и JSON-пейлоада запроса",
  },
  {
    id: "response",
    label: "Resp JSON / Body",
    hint: "Построчное сравнение JSON / текста ответа",
  },
];

interface SessionDiffViewProps {
  leftDetail: SessionDetail | null;
  rightDetail: SessionDetail | null;
  sessions?: SessionSummary[];
  resolvedTheme: "dark" | "light";
  defaultSideBySide?: boolean;
  showSectionHeader?: boolean;
  viewState?: SessionDiffViewState;
  onViewStateChange?: (patch: Partial<SessionDiffViewState>) => void;
  onBackToTraffic?: () => void;
  onSelectPair?: (leftId: number, rightId: number) => void;
  onSwapPair: () => void;
  onAnnotateSession?: (id: number) => void;
  onExpandTab?: () => void;
  onOpenStatistics?: () => void;
  onCloseDiff?: () => void;
  closeLabel?: string;
  onNotify?: (msg: string) => void;
}

export const SessionDiffView: React.FC<SessionDiffViewProps> = ({
  leftDetail,
  rightDetail,
  sessions,
  resolvedTheme,
  defaultSideBySide = true,
  showSectionHeader = false,
  viewState,
  onViewStateChange,
  onBackToTraffic,
  onSelectPair,
  onSwapPair,
  onAnnotateSession,
  onExpandTab,
  onOpenStatistics,
  onCloseDiff,
  closeLabel = "К инспектору",
  onNotify,
}) => {
  const { openContextMenu } = useContextMenu();
  const origModelPath = MONACO_MODEL_PATHS.diffOriginal;
  const modModelPath = MONACO_MODEL_PATHS.diffModified;

  const diffEditorRef = useRef<MonacoDiffEditor | null>(null);
  const [localActiveTab, setLocalActiveTab] = useState<DiffTabId>("full");
  const [localSortKeysAndHeaders, setLocalSortKeysAndHeaders] = useState(true);
  const [localIgnoreVolatileHeaders, setLocalIgnoreVolatileHeaders] =
    useState(true);
  const [localSideBySide, setLocalSideBySide] = useState(defaultSideBySide);
  const [localWordWrap, setLocalWordWrap] = useState<"on" | "off">("on");
  const [diffHunkCount, setDiffHunkCount] = useState<number>(0);
  const [copiedSide, setCopiedSide] = useState<"left" | "right" | null>(null);
  const [hexFallbackSide, setHexFallbackSide] = useState<"left" | "right" | null>(null);
  const [hydratedBodies, setHydratedBodies] = useState<
    Record<
      string,
      {
        bodyText: string | null;
        bodyBase64: string;
        bodySize: number;
      }
    >
  >({});
  const [loadingOffloaded, setLoadingOffloaded] = useState(false);

  const effectiveLeftDetail = useMemo<SessionDetail | null>(() => {
    if (!leftDetail) return null;
    const reqLoaded = hydratedBodies[`${leftDetail.summary.id}:req`];
    const respLoaded = hydratedBodies[`${leftDetail.summary.id}:resp`];
    if (!reqLoaded && !respLoaded) return leftDetail;
    return {
      ...leftDetail,
      ...(reqLoaded
        ? {
            requestBodyText: reqLoaded.bodyText,
            requestBodyBase64: reqLoaded.bodyBase64,
            requestBodyOffloaded: false,
          }
        : {}),
      ...(respLoaded
        ? {
            responseBodyText: respLoaded.bodyText,
            responseBodyBase64: respLoaded.bodyBase64,
            bodyOffloaded: false,
          }
        : {}),
    };
  }, [hydratedBodies, leftDetail]);

  const effectiveRightDetail = useMemo<SessionDetail | null>(() => {
    if (!rightDetail) return null;
    const reqLoaded = hydratedBodies[`${rightDetail.summary.id}:req`];
    const respLoaded = hydratedBodies[`${rightDetail.summary.id}:resp`];
    if (!reqLoaded && !respLoaded) return rightDetail;
    return {
      ...rightDetail,
      ...(reqLoaded
        ? {
            requestBodyText: reqLoaded.bodyText,
            requestBodyBase64: reqLoaded.bodyBase64,
            requestBodyOffloaded: false,
          }
        : {}),
      ...(respLoaded
        ? {
            responseBodyText: respLoaded.bodyText,
            responseBodyBase64: respLoaded.bodyBase64,
            bodyOffloaded: false,
          }
        : {}),
    };
  }, [hydratedBodies, rightDetail]);

  const activeTab = viewState?.activeTab ?? localActiveTab;
  const sortKeysAndHeaders =
    viewState?.sortKeysAndHeaders ?? localSortKeysAndHeaders;
  const ignoreVolatileHeaders =
    viewState?.ignoreVolatileHeaders ?? localIgnoreVolatileHeaders;
  const sideBySide = viewState?.sideBySide ?? localSideBySide;
  const wordWrap = viewState?.wordWrap ?? localWordWrap;

  const setActiveTab = (next: DiffTabId) => {
    if (onViewStateChange) {
      onViewStateChange({ activeTab: next });
    } else {
      setLocalActiveTab(next);
    }
  };
  const toggleSortKeysAndHeaders = () => {
    if (onViewStateChange) {
      onViewStateChange({ sortKeysAndHeaders: !sortKeysAndHeaders });
    } else {
      setLocalSortKeysAndHeaders((v) => !v);
    }
  };
  const toggleIgnoreVolatileHeaders = () => {
    if (onViewStateChange) {
      onViewStateChange({ ignoreVolatileHeaders: !ignoreVolatileHeaders });
    } else {
      setLocalIgnoreVolatileHeaders((v) => !v);
    }
  };
  const toggleSideBySide = () => {
    if (onViewStateChange) {
      onViewStateChange({ sideBySide: !sideBySide });
    } else {
      setLocalSideBySide((v) => !v);
    }
  };
  const toggleWordWrap = () => {
    const next = wordWrap === "on" ? "off" : "on";
    if (onViewStateChange) {
      onViewStateChange({ wordWrap: next });
    } else {
      setLocalWordWrap(next);
    }
  };

  const monacoTheme = getMonacoThemeName(resolvedTheme);

  const normOpts = useMemo<DiffNormalizationOptions>(
    () => ({
      sortKeysAndHeaders,
      ignoreVolatileHeaders,
    }),
    [sortKeysAndHeaders, ignoreVolatileHeaders]
  );

  const bundle = useMemo(() => {
    if (!effectiveLeftDetail || !effectiveRightDetail) return null;
    return buildSessionDiffBundle(effectiveLeftDetail, effectiveRightDetail, normOpts);
  }, [effectiveLeftDetail, effectiveRightDetail, normOpts]);

  const activeSection = bundle ? bundle[activeTab] : null;

  const handleLoadOffloadedBodies = async () => {
    if (
      loadingOffloaded ||
      !leftDetail ||
      !rightDetail ||
      !activeSection?.offloadedSides
    ) {
      return;
    }
    const sides = activeSection.offloadedSides;
    const tasks: Array<{ id: number; isResponse: boolean; cacheKey: string }> =
      [];
    if (sides.leftRequest) {
      tasks.push({
        id: leftDetail.summary.id,
        isResponse: false,
        cacheKey: `${leftDetail.summary.id}:req`,
      });
    }
    if (sides.rightRequest) {
      tasks.push({
        id: rightDetail.summary.id,
        isResponse: false,
        cacheKey: `${rightDetail.summary.id}:req`,
      });
    }
    if (sides.leftResponse) {
      tasks.push({
        id: leftDetail.summary.id,
        isResponse: true,
        cacheKey: `${leftDetail.summary.id}:resp`,
      });
    }
    if (sides.rightResponse) {
      tasks.push({
        id: rightDetail.summary.id,
        isResponse: true,
        cacheKey: `${rightDetail.summary.id}:resp`,
      });
    }
    if (tasks.length === 0) return;

    setLoadingOffloaded(true);
    try {
      const results = await Promise.all(
        tasks.map(async (task) => ({
          cacheKey: task.cacheKey,
          loaded: await proxyBridge.loadSessionBody(task.id, task.isResponse),
        }))
      );
      setHydratedBodies((prev) => {
        const next = { ...prev };
        for (const item of results) {
          if (item.loaded) {
            next[item.cacheKey] = {
              bodyText: item.loaded.bodyText ?? null,
              bodyBase64: item.loaded.bodyBase64,
              bodySize: item.loaded.bodySize,
            };
          }
        }
        return next;
      });
    } catch (err) {
      onNotify?.(
        `Ошибка догрузки тела для Diff: ${err instanceof Error ? err.message : String(err)}`
      );
    } finally {
      setLoadingOffloaded(false);
    }
  };

  useEffect(() => {
    const editor = diffEditorRef.current;
    if (!editor) return;
    const changes = editor.getLineChanges();
    setDiffHunkCount(changes?.length ?? 0);
  }, [activeSection?.original, activeSection?.modified, activeTab]);

  const handleCopyContent = async (side: "left" | "right") => {
    if (!activeSection) return;
    const text =
      side === "left" ? activeSection.original : activeSection.modified;
    try {
      await navigator.clipboard.writeText(text);
      setCopiedSide(side);
      window.setTimeout(() => setCopiedSide(null), 1600);
    } catch {
      // ignore clipboard errors
    }
  };

  const renderTabHeader = () =>
    showSectionHeader ? (
      <SectionHeader
        sectionId="diff"
        icon={<GitCompareArrows className="h-4 w-4 text-sky-400" />}
        leading={
          onBackToTraffic ? (
            <button
              type="button"
              onClick={onBackToTraffic}
              title="Traffic (Alt+1)"
              className="inline-flex h-6 items-center gap-1 rounded border border-hairline bg-canvas px-2 text-[11px] font-medium text-fg transition-colors hover:border-strong hover:bg-hover focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent"
            >
              <ArrowLeft className="h-3 w-3 text-accent" aria-hidden="true" />
              <span>Traffic</span>
            </button>
          ) : undefined
        }
      />
    ) : null;

  if (!leftDetail || !rightDetail || !bundle || !activeSection) {
    const canQuickPick = Boolean(sessions && sessions.length >= 2 && onSelectPair);
    return (
      <div className="pane-contain flex h-full flex-col overflow-hidden bg-surface">
        {renderTabHeader()}
        <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center text-xs text-muted">
          <GitCompareArrows className="h-7 w-7 text-sky-400/80" aria-hidden="true" />
          <p className="font-semibold text-fg">Session Diff</p>
          <p className="max-w-md leading-relaxed text-subtle">
            Выделите две строки в <code className="text-fg">Traffic</code> с
            зажатым{" "}
            <kbd className="rounded bg-elevated px-1.5 py-0.5 font-mono text-[10px] text-fg">
              Ctrl+Click
            </kbd>{" "}
            или{" "}
            <kbd className="rounded bg-elevated px-1.5 py-0.5 font-mono text-[10px] text-fg">
              Shift+Click
            </kbd>{" "}
            (либо нажмите иконку сравнения в строке), чтобы увидеть построчную
            разницу заголовков, кук и тела.
          </p>
          {canQuickPick && sessions && onSelectPair && (
            <button
              type="button"
              onClick={() => onSelectPair(sessions[0].id, sessions[1].id)}
              className="inline-flex items-center gap-1.5 rounded-md border border-sky-500/40 bg-sky-500/15 px-3 py-1.5 text-xs font-medium text-sky-300 transition-colors hover:bg-sky-500/25"
            >
              <GitCompareArrows className="h-3.5 w-3.5" aria-hidden="true" />
              <span>
                Сравнить #{sessions[0].id} и #{sessions[1].id}
              </span>
            </button>
          )}
        </div>
      </div>
    );
  }

  const leftSum = leftDetail.summary;
  const rightSum = rightDetail.summary;
  const deltaDuration = rightSum.durationMs - leftSum.durationMs;
  const deltaSize = rightSum.bodySize - leftSum.bodySize;

  const handleDiffHeaderContextMenu = (e: React.MouseEvent<HTMLDivElement>) => {
    const diffHeaderText = `A: #${leftSum.id} [${leftSum.status}] ${leftSum.method} ${leftSum.url}\nB: #${rightSum.id} [${rightSum.status}] ${rightSum.method} ${rightSum.url}`;
    openContextMenu(
      e,
      buildSessionDiffHeaderContextMenu({
        leftSummary: leftSum,
        rightSummary: rightSum,
        sortKeys: sortKeysAndHeaders,
        ignoreNoise: ignoreVolatileHeaders,
        sideBySide,
        wordWrap: wordWrap === "on",
        onSwapPair,
        onCopyDiffHeader: () =>
          void copyTextToClipboard(
            diffHeaderText,
            onNotify,
            "Скопирована сводка Session Diff"
          ),
        onCopyLeft: () => void handleCopyContent("left"),
        onCopyRight: () => void handleCopyContent("right"),
        onToggleSortKeys: toggleSortKeysAndHeaders,
        onToggleIgnoreNoise: toggleIgnoreVolatileHeaders,
        onToggleSideBySide: toggleSideBySide,
        onToggleWordWrap: toggleWordWrap,
      }),
      { ariaLabel: "Session Diff Header Context Menu" }
    );
  };

  return (
    <div className="pane-contain flex h-full flex-col overflow-hidden bg-surface">
      {renderTabHeader()}

      {/* Top Comparison Header: Session A vs Session B */}
      <div
        onContextMenu={handleDiffHeaderContextMenu}
        className="flex flex-wrap items-center justify-between gap-2 border-b border-hairline bg-elevated/60 px-3 py-2"
      >
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5 text-xs">
          {/* Left Session A */}
          <SessionEndpointPill
            badge="A"
            badgeClass="bg-sky-500/20 text-sky-300 ring-1 ring-sky-500/40"
            summary={leftSum}
            sessions={sessions}
            onSelectId={
              onSelectPair ? (id) => onSelectPair(id, rightSum.id) : undefined
            }
            onAnnotate={
              onAnnotateSession ? () => onAnnotateSession(leftSum.id) : undefined
            }
          />

          {/* Swap A <-> B */}
          <button
            type="button"
            onClick={onSwapPair}
            title="Поменять местами базовую (A) и сравниваемую (B) сессии"
            className="inline-flex h-7 shrink-0 items-center justify-center rounded-md border border-hairline bg-surface px-1.5 text-muted transition-colors hover:border-sky-500/50 hover:text-sky-300"
          >
            <ArrowLeftRight className="h-3.5 w-3.5" />
          </button>

          {/* Right Session B */}
          <SessionEndpointPill
            badge="B"
            badgeClass="bg-violet-500/20 text-violet-300 ring-1 ring-violet-500/40"
            summary={rightSum}
            sessions={sessions}
            onSelectId={
              onSelectPair ? (id) => onSelectPair(leftSum.id, id) : undefined
            }
            onAnnotate={
              onAnnotateSession
                ? () => onAnnotateSession(rightSum.id)
                : undefined
            }
          />

          {/* Delta Metrics Pill */}
          <span
            title="Разница времени и размера ответа (B относительно A)"
            className="hidden items-center gap-1.5 rounded border border-hairline bg-canvas px-2 py-0.5 font-mono text-[10px] text-muted tabular-nums 2xl:inline-flex"
          >
            <span>
              ΔTime: {deltaDuration >= 0 ? "+" : ""}
              {formatDuration(Math.abs(deltaDuration)).replace(
                /^/,
                deltaDuration < 0 ? "-" : ""
              )}
            </span>
            <span>•</span>
            <span>
              ΔSize: {deltaSize >= 0 ? "+" : "-"}
              {formatBytes(Math.abs(deltaSize))}
            </span>
          </span>
        </div>

        {/* Right Actions: Statistics / Expand / Close */}
        <div className="flex shrink-0 items-center gap-1.5">
          {onOpenStatistics && (
            <button
              type="button"
              onClick={onOpenStatistics}
              title="Открыть сводную статистику выбранных сессий (Statistics)"
              className="inline-flex h-7 items-center gap-1 rounded-md border border-hairline bg-surface px-2 text-[11px] font-medium text-fg transition-colors hover:border-accent/50 hover:text-accent"
            >
              <BarChart2 className="h-3 w-3" aria-hidden="true" />
              <span className="hidden lg:inline">Statistics (2)</span>
            </button>
          )}
          {onExpandTab && (
            <button
              type="button"
              onClick={onExpandTab}
              title="Открыть во вкладке Session Diff (Ctrl+D)"
              className="inline-flex h-7 items-center gap-1 rounded-md border border-hairline bg-surface px-2 text-[11px] font-medium text-fg transition-colors hover:border-sky-500/50 hover:text-sky-300"
            >
              <Maximize2 className="h-3 w-3" aria-hidden="true" />
              <span className="hidden xl:inline">Во вкладке</span>
            </button>
          )}
          {onCloseDiff && (
            <button
              type="button"
              onClick={onCloseDiff}
              title={closeLabel}
              className="inline-flex h-7 items-center gap-1 rounded-md border border-hairline bg-surface px-2 text-[11px] text-muted transition-colors hover:bg-hover hover:text-fg"
            >
              <X className="h-3.5 w-3.5" />
              <span className="hidden sm:inline">{closeLabel}</span>
            </button>
          )}
        </div>
      </div>

      {/* Diff Scope Tabs & Normalization Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-hairline bg-surface px-2.5 py-1.5">
        <div className="flex items-center gap-1 overflow-x-auto">
          {DIFF_TABS.map((t) => {
            const hasDiff = bundle[t.id].hasDiff;
            const isActive = activeTab === t.id;
            return (
              <button
                key={t.id}
                type="button"
                onClick={() => setActiveTab(t.id)}
                title={t.hint}
                className={`inline-flex shrink-0 items-center gap-1.5 rounded-md px-2.5 py-1 text-[11px] font-medium transition-colors ${
                  isActive
                    ? "bg-elevated text-fg ring-1 ring-strong"
                    : hasDiff
                      ? "text-amber-300 hover:bg-hover hover:text-fg"
                      : "text-muted hover:bg-hover hover:text-fg"
                }`}
              >
                <span>{t.label}</span>
                {hasDiff ? (
                  <span
                    title={
                      bundle[t.id].offloadedSides
                        ? "Требуется догрузка выгруженного тела"
                        : "Обнаружены различия"
                    }
                    className="h-1.5 w-1.5 rounded-full bg-amber-400"
                  />
                ) : (
                  <span
                    title="Идентично"
                    className="font-mono text-[9px] text-emerald-400/80"
                  >
                    =
                  </span>
                )}
              </button>
            );
          })}
        </div>

        {/* Normalization & Diff Navigation Controls */}
        <div className="flex items-center gap-1">
          {/* Diff Hunk Stepper */}
          <div className="mr-1 inline-flex items-center rounded-md border border-hairline bg-canvas px-1.5 py-0.5 font-mono text-[10px] text-muted tabular-nums">
            <span
              className={
                activeSection.hasDiff ? "text-amber-300" : "text-emerald-400"
              }
            >
              {activeSection.hasDiff
                ? `${diffHunkCount || "•"} diff`
                : "Identical"}
            </span>
            <button
              type="button"
              disabled={!activeSection.hasDiff}
              onClick={() => diffEditorRef.current?.goToDiff("previous")}
              title="Предыдущее отличие"
              className="ml-1 rounded p-0.5 hover:bg-hover hover:text-fg disabled:opacity-35"
            >
              <ChevronUp className="h-3 w-3" />
            </button>
            <button
              type="button"
              disabled={!activeSection.hasDiff}
              onClick={() => diffEditorRef.current?.goToDiff("next")}
              title="Следующее отличие"
              className="rounded p-0.5 hover:bg-hover hover:text-fg disabled:opacity-35"
            >
              <ChevronDown className="h-3 w-3" />
            </button>
          </div>

          <button
            type="button"
            onClick={toggleSortKeysAndHeaders}
            aria-pressed={sortKeysAndHeaders}
            title="Сортировать ключи JSON, куки и HTTP-заголовки по алфавиту для чистого структурного сравнения"
            className={`inline-flex h-6 items-center gap-1 rounded border px-1.5 text-[10px] font-medium transition-colors ${
              sortKeysAndHeaders
                ? "border-sky-500/40 bg-sky-500/15 text-sky-300"
                : "border-hairline bg-canvas text-muted hover:text-fg"
            }`}
          >
            <ArrowDownAz className="h-3 w-3" />
            <span className="hidden lg:inline">Sort Keys</span>
          </button>

          <button
            type="button"
            onClick={toggleIgnoreVolatileHeaders}
            aria-pressed={ignoreVolatileHeaders}
            title="Скрывать шумовые заголовки (Date, X-Request-Id, Age, ETag, Content-Length)"
            className={`inline-flex h-6 items-center gap-1 rounded border px-1.5 text-[10px] font-medium transition-colors ${
              ignoreVolatileHeaders
                ? "border-teal-500/40 bg-teal-500/15 text-teal-300"
                : "border-hairline bg-canvas text-muted hover:text-fg"
            }`}
          >
            <FilterX className="h-3 w-3" />
            <span className="hidden lg:inline">No-Noise</span>
          </button>

          <button
            type="button"
            onClick={toggleSideBySide}
            aria-pressed={sideBySide}
            title={
              sideBySide
                ? "Переключить в компактный Inline Diff"
                : "Переключить в двухколоночный Side-by-Side Diff"
            }
            className={`inline-flex h-6 items-center gap-1 rounded border px-1.5 text-[10px] font-medium transition-colors ${
              sideBySide
                ? "border-violet-500/40 bg-violet-500/15 text-violet-300"
                : "border-hairline bg-canvas text-muted hover:text-fg"
            }`}
          >
            {sideBySide ? (
              <Columns2 className="h-3 w-3" />
            ) : (
              <Rows2 className="h-3 w-3" />
            )}
            <span className="hidden xl:inline">
              {sideBySide ? "Split" : "Inline"}
            </span>
          </button>

          <button
            type="button"
            onClick={toggleWordWrap}
            aria-pressed={wordWrap === "on"}
            title="Перенос длинных строк (Word Wrap)"
            className={`inline-flex h-6 items-center rounded border px-1.5 text-[10px] transition-colors ${
              wordWrap === "on"
                ? "border-strong bg-elevated text-fg"
                : "border-hairline bg-canvas text-muted hover:text-fg"
            }`}
          >
            <WrapText className="h-3 w-3" />
          </button>

          <button
            type="button"
            onClick={() => void handleCopyContent("right")}
            title="Скопировать правую панель (B)"
            className="inline-flex h-6 items-center gap-1 rounded border border-hairline bg-canvas px-1.5 text-[10px] text-muted hover:text-fg"
          >
            {copiedSide === "right" ? (
              <Check className="h-3 w-3 text-emerald-400" />
            ) : (
              <Copy className="h-3 w-3" />
            )}
          </button>
        </div>
      </div>

      {/* Offloaded SQLite Notice Banner when body is not hydrated */}
      {activeSection.offloadedSides && (
        <div
          data-testid="diff-offloaded-banner"
          className="flex flex-wrap items-center justify-between gap-2 border-b border-amber-500/30 bg-amber-500/10 px-3 py-1.5 text-[11px] text-amber-200"
        >
          <div className="flex items-center gap-2">
            <Database className="h-3.5 w-3.5 shrink-0 text-amber-400" />
            <span>
              Часть тела выгружена в SQLite — сравнение неполное (не считается
              идентичным) до догрузки содержимого.
            </span>
          </div>
          <button
            type="button"
            disabled={loadingOffloaded}
            onClick={() => void handleLoadOffloadedBodies()}
            className="inline-flex h-6 items-center rounded border border-amber-400/50 bg-surface px-2 text-[11px] font-medium text-fg transition-colors hover:bg-hover disabled:opacity-50"
          >
            {loadingOffloaded ? "Догрузка…" : "Догрузить тела"}
          </button>
        </div>
      )}

      {/* Monaco DiffEditor Surface */}
      <div className="flex-1 overflow-hidden bg-canvas">
        {(() => {
          const origBytes = getUtf8ByteLength(activeSection.original);
          const modBytes = getUtf8ByteLength(activeSection.modified);
          const largestBytes = Math.max(origBytes, modBytes);
          const exceedsLimit =
            exceedsMonacoRenderLimit(activeSection.original) ||
            exceedsMonacoRenderLimit(activeSection.modified);
          const hexIsReq = activeTab === "request";
          const largerSide: "left" | "right" =
            origBytes >= modBytes ? "left" : "right";
          const handleSaveLargerSide = async () => {
            const target =
              largerSide === "left"
                ? (effectiveLeftDetail ?? leftDetail)
                : (effectiveRightDetail ?? rightDetail);
            const isResp = !hexIsReq;
            try {
              const path = await proxyBridge.pickSaveFileDialog({
                title: `Save ${isResp ? "Response" : "Request"} Body (#${target.summary.id})`,
                defaultName: `session_${target.summary.id}_${isResp ? "response" : "request"}.bin`,
                filters: [{ name: "All Files (*.*)", extensions: ["*"] }],
              });
              if (!path) return;
              const bytes = await proxyBridge.saveSessionBodyFile(
                target.summary.id,
                isResp,
                path
              );
              onNotify?.(
                `Сохранено тело #${target.summary.id} (${formatBytes(bytes)})`
              );
            } catch (err) {
              onNotify?.(
                `Ошибка сохранения: ${err instanceof Error ? err.message : String(err)}`
              );
            }
          };

          if (exceedsLimit && hexFallbackSide) {
            const target =
              hexFallbackSide === "left"
                ? (effectiveLeftDetail ?? leftDetail)
                : (effectiveRightDetail ?? rightDetail);
            const hexB64 = hexIsReq
              ? target.requestBodyBase64
              : target.responseBodyBase64;
            return (
              <div className="flex h-full flex-col overflow-hidden">
                <div className="flex items-center justify-between border-b border-hairline bg-elevated/60 px-3 py-1.5 text-[11px]">
                  <span className="font-mono text-fg">
                    HexViewer • Сессия {hexFallbackSide === "left" ? "A" : "B"} (#{target.summary.id})
                  </span>
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() =>
                        setHexFallbackSide((prev) =>
                          prev === "left" ? "right" : "left"
                        )
                      }
                      className="rounded border border-hairline bg-surface px-2 py-0.5 text-muted hover:text-fg"
                    >
                      Переключить на {hexFallbackSide === "left" ? "B" : "A"}
                    </button>
                    <button
                      type="button"
                      onClick={() => setHexFallbackSide(null)}
                      className="rounded border border-hairline bg-surface px-2 py-0.5 text-muted hover:text-fg"
                    >
                      Назад
                    </button>
                  </div>
                </div>
                <div className="min-h-0 flex-1 overflow-hidden">
                  <React.Suspense
                    fallback={
                      <div className="flex h-full items-center justify-center text-xs text-muted">
                        Загрузка HexViewer…
                      </div>
                    }
                  >
                    <HexViewer
                      base64Data={hexB64}
                      onSaveBodyAs={() => void handleSaveLargerSide()}
                      onNotify={onNotify}
                    />
                  </React.Suspense>
                </div>
              </div>
            );
          }

          if (exceedsLimit) {
            return (
              <MonacoSizeGuardNotice
                payloadLabel="сравнение сессий"
                sizeBytes={largestBytes}
                onOpenHexViewer={() => setHexFallbackSide(largerSide)}
                onSaveToDisk={() => void handleSaveLargerSide()}
              />
            );
          }

          return (
            <SafeMonacoDiffEditor
              height="100%"
              theme={monacoTheme}
              language={activeSection.language}
              original={activeSection.original}
              modified={activeSection.modified}
              originalModelPath={origModelPath}
              modifiedModelPath={modModelPath}
              keepCurrentOriginalModel
              keepCurrentModifiedModel
              onMount={(editor, monaco) => {
                diffEditorRef.current = editor;
                setDiffHunkCount(editor.getLineChanges()?.length ?? 0);
                const sub = editor.onDidUpdateDiff(() => {
                  setDiffHunkCount(editor.getLineChanges()?.length ?? 0);
                });
                editor.onDidDispose(() => {
                  sub.dispose();
                  diffEditorRef.current = null;
                  // Dispose text models strictly AFTER DiffEditorWidget has detached them
                  monaco.editor
                    .getModel(monaco.Uri.parse(origModelPath))
                    ?.dispose();
                  monaco.editor
                    .getModel(monaco.Uri.parse(modModelPath))
                    ?.dispose();
                });
              }}
              options={{
                readOnly: true,
                originalEditable: false,
                renderSideBySide: sideBySide,
                useInlineViewWhenSpaceIsLimited: true,
                minimap: { enabled: false },
                fontSize: 12,
                wordWrap,
                diffWordWrap: wordWrap,
                scrollBeyondLastLine: false,
                renderIndicators: true,
                ignoreTrimWhitespace: false,
              }}
            />
          );
        })()}
      </div>
    </div>
  );
};

const SessionEndpointPill: React.FC<{
  badge: string;
  badgeClass: string;
  summary: SessionSummary;
  sessions?: SessionSummary[];
  onSelectId?: (id: number) => void;
  onAnnotate?: () => void;
}> = ({ badge, badgeClass, summary, sessions, onSelectId, onAnnotate }) => {
  const statusTone =
    summary.status >= 400
      ? "bg-rose-500/20 text-rose-300"
      : summary.status >= 300
        ? "bg-amber-500/20 text-amber-300"
        : "bg-emerald-500/15 text-emerald-400";

  const validMarkedColor = sanitizeMarkedColor(summary.markedColor);

  return (
    <div className="flex min-w-0 max-w-full items-center gap-1.5 rounded-md border border-hairline bg-canvas px-2 py-1 font-mono text-[11px]">
      <span
        style={
          validMarkedColor
            ? { boxShadow: `0 0 0 2px ${validMarkedColor}` }
            : undefined
        }
        className={`inline-flex h-4 w-4 shrink-0 items-center justify-center rounded text-[10px] font-bold ${badgeClass}`}
      >
        {badge}
      </span>

      {sessions && sessions.length > 0 && onSelectId ? (
        <VirtualizedSessionSelector
          badge={badge}
          selectedSummary={summary}
          sessions={sessions}
          onSelectId={onSelectId}
          ariaLabel={`Выбрать сессию ${badge} для сравнения`}
        />
      ) : (
        <span
          className="max-w-[180px] truncate text-fg"
          title={`#${summary.id} ${summary.method} ${summary.url}${summary.comment ? ` • ${summary.comment}` : ""}`}
        >
          <span className="text-subtle">#{summary.id}</span>{" "}
          <span className="font-semibold">{summary.method}</span>{" "}
          <span>{summary.path}</span>
        </span>
      )}

      <span className={`shrink-0 rounded px-1 py-0.2 text-[10px] font-semibold ${statusTone}`}>
        {summary.status}
      </span>

      {summary.comment && (
        <span
          title={summary.comment}
          className="hidden max-w-[130px] truncate rounded bg-amber-500/15 px-1.5 py-0.2 font-sans text-[10px] text-amber-300 xl:inline"
        >
          💬 {summary.comment}
        </span>
      )}

      {onAnnotate && (
        <button
          type="button"
          onClick={onAnnotate}
          title={`Добавить или изменить заметку сессии #${summary.id} (M)`}
          className="shrink-0 rounded p-0.5 text-subtle hover:bg-hover hover:text-amber-300"
        >
          <MessageSquarePlus className="h-3 w-3" />
        </button>
      )}
    </div>
  );
};
