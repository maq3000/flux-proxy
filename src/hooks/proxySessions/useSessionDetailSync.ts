import { useCallback, useEffect, useMemo, useRef } from "react";
import { proxyBridge } from "../../lib/tauriBridge";
import {
  getCompiledMatrixCached,
  getFilteredSessionsCached,
} from "../../lib/trafficFilter";
import { useFilterStore } from "../../stores/filterStore";
import { findSessionById, useProxyStore } from "../../stores/proxyStore";
import type { SessionSummary } from "../../types/proxy";

export function useSessionDetailSync(): void {
  const selectedId = useProxyStore((s) => s.selectedId);
  const selectedIds = useProxyStore((s) => s.selectedIds);
  const setSelectedDetail = useProxyStore((s) => s.setSelectedDetail);
  const setDiffLeftDetail = useProxyStore((s) => s.setDiffLeftDetail);
  const setDiffRightDetail = useProxyStore((s) => s.setDiffRightDetail);
  const setToastMessage = useProxyStore((s) => s.setToastMessage);

  const showToast = useCallback(
    (msg: string) => {
      setToastMessage(msg);
      window.setTimeout(() => {
        setToastMessage((prev) => (prev === msg ? null : prev));
      }, 3200);
    },
    [setToastMessage]
  );

  // Primitive selector keeps this hook immune to unrelated session batches.
  const selectedSummarySignature = useProxyStore((s) => {
    if (s.selectedId === null) return "";
    const found = findSessionById(s.sessions, s.sessionIndexById, s.selectedId);
    if (!found) return "";
    return `${found.status}:${found.bodySize}:${found.durationMs}:${found.contentType}:${found.error ?? ""}:${found.breakpointPaused ?? ""}:${found.breakpointModified ? "1" : "0"}:${found.comment ?? ""}:${found.markedColor ?? ""}:${found.wsOpen ? "1" : "0"}`;
  });

  const selectedIdRef = useRef<number | null>(selectedId);
  selectedIdRef.current = selectedId;

  // Fetch full SessionDetail on-demand when selected row changes or updates in-place
  useEffect(() => {
    let active = true;
    const targetId = selectedId;
    if (targetId === null) {
      setSelectedDetail(null);
      return;
    }
    setSelectedDetail((prev) =>
      prev && prev.summary.id === targetId ? prev : null
    );
    void proxyBridge
      .getSessionDetail(targetId)
      .then((detail) => {
        if (!active || selectedIdRef.current !== targetId) return;
        setSelectedDetail(detail);
      })
      .catch((err) => {
        if (!active || selectedIdRef.current !== targetId) return;
        setSelectedDetail(null);
        showToast(
          `⚠️ Ошибка загрузки деталей сессии #${targetId}: ${
            err instanceof Error ? err.message : String(err)
          }`
        );
      });
    return () => {
      active = false;
    };
  }, [selectedId, selectedSummarySignature, setSelectedDetail, showToast]);

  const diffLeftId = selectedIds.length >= 2 ? selectedIds[0] : null;
  const diffRightId = selectedIds.length >= 2 ? selectedIds[1] : null;

  const diffPairSignature = useProxyStore((s) => {
    if (s.selectedIds.length < 2) return "";
    const leftId = s.selectedIds[0];
    const rightId = s.selectedIds[1];
    const l = findSessionById(s.sessions, s.sessionIndexById, leftId);
    const r = findSessionById(s.sessions, s.sessionIndexById, rightId);
    const sig = (item?: SessionSummary) =>
      item
        ? `${item.status}:${item.bodySize}:${item.durationMs}:${item.contentType}:${item.error ?? ""}:${item.comment ?? ""}:${item.markedColor ?? ""}`
        : "none";
    return `${leftId}(${sig(l)})|${rightId}(${sig(r)})`;
  });

  // Fetch full SessionDetails for both compared sessions when 2+ rows are selected
  useEffect(() => {
    let active = true;
    if (diffLeftId === null || diffRightId === null) {
      setDiffLeftDetail(null);
      setDiffRightDetail(null);
      return;
    }
    const targetLeft = diffLeftId;
    const targetRight = diffRightId;
    setDiffLeftDetail((prev) =>
      prev && prev.summary.id === targetLeft ? prev : null
    );
    setDiffRightDetail((prev) =>
      prev && prev.summary.id === targetRight ? prev : null
    );
    void Promise.all([
      proxyBridge.getSessionDetail(targetLeft),
      proxyBridge.getSessionDetail(targetRight),
    ])
      .then(([left, right]) => {
        if (!active) return;
        setDiffLeftDetail(left);
        setDiffRightDetail(right);
      })
      .catch((err) => {
        if (!active) return;
        setDiffLeftDetail(null);
        setDiffRightDetail(null);
        showToast(
          `⚠️ Ошибка загрузки сессий для сравнения: ${
            err instanceof Error ? err.message : String(err)
          }`
        );
      });
    return () => {
      active = false;
    };
  }, [
    diffLeftId,
    diffPairSignature,
    diffRightId,
    setDiffLeftDetail,
    setDiffRightDetail,
    showToast,
  ]);
}

export function useFilteredSessions() {
  const sessions = useProxyStore((s) => s.sessions);
  const filterQuery = useFilterStore((s) => s.filterQuery);
  const useRegex = useFilterStore((s) => s.useRegex);
  const quickCategory = useFilterStore((s) => s.quickCategory);
  const matrixEnabled = useFilterStore((s) => s.matrixEnabled);
  const filterRules = useFilterStore((s) => s.filterRules);
  const thresholds = useFilterStore((s) => s.thresholds);
  const hostListFilter = useFilterStore((s) => s.hostListFilter);

  const compiledMatrix = useMemo(
    () => getCompiledMatrixCached(filterRules),
    [filterRules]
  );

  const { filteredSessions, regexError } = useMemo(
    () =>
      getFilteredSessionsCached(sessions, {
        filterQuery,
        useRegex,
        quickCategory,
        matrixEnabled,
        filterRules,
        thresholds,
        hostListFilter,
      }),
    [
      sessions,
      filterQuery,
      useRegex,
      quickCategory,
      matrixEnabled,
      filterRules,
      thresholds,
      hostListFilter,
    ]
  );

  return {
    filteredSessions,
    regexError,
    ruleErrors: compiledMatrix.ruleErrors,
    totalSessionsCount: sessions.length,
  };
}
