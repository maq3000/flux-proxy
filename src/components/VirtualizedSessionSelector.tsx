import React, {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { Check, ChevronDown, Search, X } from "lucide-react";
import type { SessionSummary } from "../types/proxy";

export interface VirtualizedSessionSelectorProps {
  badge: string;
  selectedSummary: SessionSummary;
  sessions: SessionSummary[];
  onSelectId: (id: number) => void;
  ariaLabel: string;
}

interface FixedCoords {
  top: number;
  left: number;
}

function supportsAnchorPositionArea(): boolean {
  if (typeof CSS === "undefined" || typeof CSS.supports !== "function") {
    return false;
  }
  try {
    return CSS.supports("position-area", "block-end");
  } catch {
    return false;
  }
}

function supportsNativePopover(el: HTMLElement | null): boolean {
  return (
    Boolean(el) &&
    typeof HTMLElement !== "undefined" &&
    "popover" in HTMLElement.prototype &&
    typeof (el as HTMLElement & { showPopover?: unknown }).showPopover ===
      "function"
  );
}

const OPTION_ROW_HEIGHT = 30;
const LISTBOX_HEIGHT = 280;

interface VirtualizedSessionListboxProps {
  badge: string;
  listboxId: string;
  ariaLabel: string;
  selectedId: number;
  sessions: SessionSummary[];
  onSelect: (id: number) => void;
  onClose: (restoreFocus?: boolean) => void;
}

const VirtualizedSessionListbox: React.FC<VirtualizedSessionListboxProps> = ({
  badge,
  listboxId,
  ariaLabel,
  selectedId,
  sessions,
  onSelect,
  onClose,
}) => {
  const [query, setQuery] = useState("");
  const searchInputRef = useRef<HTMLInputElement>(null);
  const listScrollRef = useRef<HTMLDivElement>(null);

  const filteredSessions = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return sessions;
    const out: SessionSummary[] = [];
    for (let i = 0; i < sessions.length; i += 1) {
      const s = sessions[i];
      if (
        `#${s.id}`.includes(q) ||
        String(s.status).includes(q) ||
        s.method.toLowerCase().includes(q) ||
        s.host.toLowerCase().includes(q) ||
        s.path.toLowerCase().includes(q) ||
        (s.comment ? s.comment.toLowerCase().includes(q) : false)
      ) {
        out.push(s);
      }
    }
    return out;
  }, [query, sessions]);

  const [highlightedIndex, setHighlightedIndex] = useState<number>(() => {
    const idx = sessions.findIndex((s) => s.id === selectedId);
    return idx >= 0 ? idx : 0;
  });

  useEffect(() => {
    if (filteredSessions.length === 0) {
      setHighlightedIndex(-1);
      return;
    }
    const matchIdx = filteredSessions.findIndex((s) => s.id === selectedId);
    setHighlightedIndex(matchIdx >= 0 ? matchIdx : 0);
  }, [filteredSessions, selectedId]);

  const rowVirtualizer = useVirtualizer({
    count: filteredSessions.length,
    getScrollElement: () => listScrollRef.current,
    estimateSize: () => OPTION_ROW_HEIGHT,
    overscan: 8,
    initialRect: { width: 340, height: LISTBOX_HEIGHT },
  });

  useEffect(() => {
    searchInputRef.current?.focus({ preventScroll: true });
    const idx = sessions.findIndex((s) => s.id === selectedId);
    if (idx >= 0) {
      rowVirtualizer.scrollToIndex(idx, { align: "center" });
    }
    // Run only when listbox mounts upon opening
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const activeSession =
    highlightedIndex >= 0 && highlightedIndex < filteredSessions.length
      ? filteredSessions[highlightedIndex]
      : undefined;
  const activeOptionId = activeSession
    ? `${listboxId}-opt-${activeSession.id}`
    : undefined;

  const moveHighlight = (nextIndex: number) => {
    if (filteredSessions.length === 0) return;
    const clamped = Math.max(
      0,
      Math.min(filteredSessions.length - 1, nextIndex)
    );
    setHighlightedIndex(clamped);
    rowVirtualizer.scrollToIndex(clamped, { align: "auto" });
  };

  const handleSearchKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      moveHighlight(highlightedIndex < 0 ? 0 : highlightedIndex + 1);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      moveHighlight(highlightedIndex < 0 ? 0 : highlightedIndex - 1);
    } else if (e.key === "PageDown") {
      e.preventDefault();
      moveHighlight((highlightedIndex < 0 ? 0 : highlightedIndex) + 8);
    } else if (e.key === "PageUp") {
      e.preventDefault();
      moveHighlight((highlightedIndex < 0 ? 0 : highlightedIndex) - 8);
    } else if (e.key === "Enter") {
      if (activeSession) {
        e.preventDefault();
        onSelect(activeSession.id);
      }
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      onClose(true);
    }
  };

  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-center gap-1.5 rounded-md border border-strong bg-canvas px-2 py-1 focus-within:border-accent">
        <Search className="h-3.5 w-3.5 shrink-0 text-muted" aria-hidden="true" />
        <input
          ref={searchInputRef}
          type="search"
          role="combobox"
          aria-autocomplete="list"
          aria-expanded={true}
          aria-controls={listboxId}
          aria-activedescendant={activeOptionId}
          aria-label={`Поиск сессии ${badge}`}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={handleSearchKeyDown}
          placeholder="Фильтр по #id, статусу, методу, хосту, пути..."
          className="min-w-0 flex-1 bg-transparent font-sans text-xs text-fg placeholder:text-subtle focus:outline-none"
        />
        {query && (
          <button
            type="button"
            onClick={() => {
              setQuery("");
              searchInputRef.current?.focus({ preventScroll: true });
            }}
            aria-label={`Очистить поиск сессии ${badge}`}
            className="inline-flex min-h-6 min-w-6 items-center justify-center rounded text-muted hover:bg-hover hover:text-fg"
          >
            <X className="h-3 w-3" aria-hidden="true" />
          </button>
        )}
        <span className="shrink-0 rounded bg-elevated px-1.5 py-0.5 font-mono text-[10px] text-muted tabular-nums">
          {filteredSessions.length.toLocaleString("en-US")} /{" "}
          {sessions.length.toLocaleString("en-US")}
        </span>
      </div>

      <div
        ref={listScrollRef}
        id={listboxId}
        role="listbox"
        aria-label={ariaLabel}
        style={{ height: `${LISTBOX_HEIGHT}px` }}
        className="overflow-y-auto overscroll-contain rounded border border-hairline bg-canvas"
      >
        {filteredSessions.length === 0 ? (
          <div className="flex h-full items-center justify-center px-3 text-center text-[11px] text-muted">
            Нет сессий, подходящих под запрос «{query.trim()}»
          </div>
        ) : (
          <div
            style={{
              height: `${rowVirtualizer.getTotalSize()}px`,
              width: "100%",
              position: "relative",
            }}
          >
            {rowVirtualizer.getVirtualItems().map((virtualRow) => {
              const s = filteredSessions[virtualRow.index];
              if (!s) return null;
              const isSelected = s.id === selectedId;
              const isHighlighted = virtualRow.index === highlightedIndex;
              const statusTone =
                s.status >= 400
                  ? "text-rose-400"
                  : s.status >= 300
                    ? "text-amber-300"
                    : "text-emerald-400";

              return (
                <div
                  key={s.id}
                  id={`${listboxId}-opt-${s.id}`}
                  role="option"
                  aria-selected={isSelected}
                  data-session-option={s.id}
                  data-highlighted={isHighlighted ? "true" : undefined}
                  onMouseEnter={() => setHighlightedIndex(virtualRow.index)}
                  onClick={() => onSelect(s.id)}
                  style={{
                    position: "absolute",
                    top: 0,
                    left: 0,
                    width: "100%",
                    height: `${virtualRow.size}px`,
                    transform: `translateY(${virtualRow.start}px)`,
                  }}
                  className={`flex cursor-pointer items-center gap-1.5 border-b border-hairline/40 px-2 font-mono text-[11px] transition-colors ${
                    isSelected
                      ? "bg-selected text-fg"
                      : isHighlighted
                        ? "bg-hover text-fg"
                        : "text-fg hover:bg-hover/70"
                  }`}
                >
                  <span className="w-4 shrink-0 text-accent">
                    {isSelected && (
                      <Check className="h-3 w-3" aria-hidden="true" />
                    )}
                  </span>
                  <span className="shrink-0 text-subtle tabular-nums">
                    #{s.id}
                  </span>
                  <span
                    className={`shrink-0 text-[10px] font-semibold tabular-nums ${statusTone}`}
                  >
                    [{s.status}]
                  </span>
                  <span className="shrink-0 font-semibold">{s.method}</span>
                  <span className="min-w-0 flex-1 truncate text-fg">
                    {s.host}
                    {s.path}
                  </span>
                  {s.comment && (
                    <span className="max-w-[90px] shrink-0 truncate rounded bg-amber-500/15 px-1 text-[10px] text-amber-300">
                      💬 {s.comment}
                    </span>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
};

export const VirtualizedSessionSelector: React.FC<
  VirtualizedSessionSelectorProps
> = ({ badge, selectedSummary, sessions, onSelectId, ariaLabel }) => {
  const reactId = useId();
  const safeId = reactId.replace(/[^a-zA-Z0-9_-]/g, "");
  const popoverId = `diff-selector-popover-${safeId}`;
  const listboxId = `diff-selector-listbox-${safeId}`;

  const wrapperRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);

  const [open, setOpen] = useState(false);
  const [coords, setCoords] = useState<FixedCoords | null>(null);

  const updateFallbackCoords = useCallback(() => {
    if (supportsAnchorPositionArea()) {
      setCoords(null);
      return;
    }
    const trigger = triggerRef.current;
    const popover = popoverRef.current;
    if (!trigger) return;
    const rect = trigger.getBoundingClientRect();
    const popWidth = popover?.offsetWidth || 384;
    const popHeight = popover?.offsetHeight || 340;
    const vw = window.innerWidth || 1024;
    const vh = window.innerHeight || 768;

    const left = Math.max(8, Math.min(rect.left, vw - popWidth - 8));
    let top = rect.bottom + 4;
    if (top + popHeight > vh - 8 && rect.top > popHeight + 8) {
      top = Math.max(8, rect.top - popHeight - 4);
    }
    setCoords({ top: Math.round(top), left: Math.round(left) });
  }, []);

  const openSelector = useCallback(() => {
    const popover = popoverRef.current;
    const trigger = triggerRef.current;
    if (popover && supportsNativePopover(popover)) {
      try {
        if (!popover.matches(":popover-open")) {
          (
            popover as HTMLElement & {
              showPopover: (opts?: { source?: HTMLElement }) => void;
            }
          ).showPopover(trigger ? { source: trigger } : undefined);
        }
      } catch {
        // Fallback to state-driven visibility
      }
    }
    setOpen(true);
    window.requestAnimationFrame(updateFallbackCoords);
  }, [updateFallbackCoords]);

  const closeSelector = useCallback((restoreFocus = false) => {
    const popover = popoverRef.current;
    if (popover && supportsNativePopover(popover)) {
      try {
        if (popover.matches(":popover-open")) {
          (
            popover as HTMLElement & {
              hidePopover: () => void;
            }
          ).hidePopover();
        }
      } catch {
        // Ignore if already closed
      }
    }
    setOpen(false);
    if (restoreFocus) {
      triggerRef.current?.focus({ preventScroll: true });
    }
  }, []);

  useEffect(() => {
    const popover = popoverRef.current;
    if (!popover) return;
    const onToggle = (e: Event) => {
      const evt = e as Event & { newState?: string };
      if (evt.newState === "open") {
        setOpen(true);
        window.requestAnimationFrame(updateFallbackCoords);
      } else if (evt.newState === "closed") {
        setOpen(false);
      }
    };
    popover.addEventListener("toggle", onToggle);
    return () => popover.removeEventListener("toggle", onToggle);
  }, [updateFallbackCoords]);

  useEffect(() => {
    if (!open) return;

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        closeSelector(true);
      }
    };

    const onPointerDown = (e: PointerEvent) => {
      const target = e.target;
      if (
        target instanceof Node &&
        wrapperRef.current &&
        !wrapperRef.current.contains(target)
      ) {
        closeSelector(false);
      }
    };

    document.addEventListener("keydown", onKeyDown, true);
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => {
      document.removeEventListener("keydown", onKeyDown, true);
      document.removeEventListener("pointerdown", onPointerDown, true);
    };
  }, [open, closeSelector]);

  const handleSelectOption = useCallback(
    (id: number) => {
      onSelectId(id);
      closeSelector(true);
    },
    [closeSelector, onSelectId]
  );

  const selectedLabel = `#${selectedSummary.id} [${selectedSummary.status}] ${selectedSummary.method} ${selectedSummary.host}${selectedSummary.path.slice(0, 36)}`;

  return (
    <div ref={wrapperRef} className="relative inline-flex min-w-0 items-center">
      <button
        ref={triggerRef}
        type="button"
        aria-label={ariaLabel}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={listboxId}
        onClick={() => {
          if (open) {
            closeSelector(false);
          } else {
            openSelector();
          }
        }}
        title={selectedLabel}
        className="inline-flex min-h-6 max-w-[240px] items-center gap-1 rounded px-1 py-0.5 text-left font-mono text-[11px] text-fg transition-colors hover:bg-hover focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent"
      >
        <span className="min-w-0 flex-1 truncate">{selectedLabel}</span>
        <ChevronDown
          className="h-3 w-3 shrink-0 text-muted"
          aria-hidden="true"
        />
      </button>

      <div
        ref={popoverRef}
        id={popoverId}
        data-open={open ? "true" : undefined}
        {...({ popover: "auto" } as Record<string, string>)}
        style={
          coords
            ? {
                top: `${coords.top}px`,
                left: `${coords.left}px`,
              }
            : undefined
        }
        className={`session-diff-selector-popover z-[90] w-[min(24rem,calc(100vw-16px))] rounded-lg border border-strong bg-surface p-2 text-xs text-fg shadow-popover ${
          open ? "flex flex-col" : "hidden"
        }`}
      >
        {open ? (
          <VirtualizedSessionListbox
            badge={badge}
            listboxId={listboxId}
            ariaLabel={ariaLabel}
            selectedId={selectedSummary.id}
            sessions={sessions}
            onSelect={handleSelectOption}
            onClose={closeSelector}
          />
        ) : null}
      </div>
    </div>
  );
};
