import { useCallback, type MutableRefObject } from "react";
import {
  formatBytes,
  suggestSessionBodyFileName,
} from "../../lib/formatters";
import {
  type FileDialogFilter,
  isTauriRuntime,
  proxyBridge,
} from "../../lib/tauriBridge";
import { getFilteredSessionsSnapshot } from "../../lib/trafficFilter";
import { findSessionById, useProxyStore } from "../../stores/proxyStore";
import type {
  SanitizationOptions,
  SessionDetail,
  SessionSummary,
} from "../../types/proxy";

export interface UseSessionOperationsOptions {
  selectionAnchorIdRef: MutableRefObject<number | null>;
  pendingQueueRef: MutableRefObject<SessionSummary[]>;
  sessionRetentionLimitRef: MutableRefObject<number | null>;
  setSelectedId: (id: number | null) => void;
  refreshStorageStats: () => Promise<void>;
  showToast: (msg: string) => void;
}

export function useSessionOperations({
  selectionAnchorIdRef,
  pendingQueueRef,
  sessionRetentionLimitRef,
  setSelectedId,
  refreshStorageStats,
  showToast,
}: UseSessionOperationsOptions) {
  const setSessions = useProxyStore((s) => s.setSessions);
  const setSelectedIdState = useProxyStore((s) => s.setSelectedIdState);
  const setSelectedIds = useProxyStore((s) => s.setSelectedIds);
  const setSelectedDetail = useProxyStore((s) => s.setSelectedDetail);
  const setDiffLeftDetail = useProxyStore((s) => s.setDiffLeftDetail);
  const setDiffRightDetail = useProxyStore((s) => s.setDiffRightDetail);

  const toggleSessionSelection = useCallback(
    (id: number) => {
      selectionAnchorIdRef.current = id;
      const currentSelectedId = useProxyStore.getState().selectedId;
      setSelectedIds((prev) => {
        const base =
          prev.length === 0 && currentSelectedId !== null
            ? [currentSelectedId]
            : prev;
        if (base.includes(id)) {
          const next = base.filter((item) => item !== id);
          const nextPrimary = next.length > 0 ? next[next.length - 1] : null;
          selectionAnchorIdRef.current = nextPrimary;
          setSelectedIdState(nextPrimary);
          return next;
        }
        const next = [...base, id];
        setSelectedIdState(id);
        return next;
      });
    },
    [selectionAnchorIdRef, setSelectedIdState, setSelectedIds]
  );

  const selectSessionRange = useCallback(
    (targetId: number, orderedSessions?: SessionSummary[]) => {
      const pool = orderedSessions ?? getFilteredSessionsSnapshot();
      const storeState = useProxyStore.getState();
      const anchor =
        selectionAnchorIdRef.current ??
        storeState.selectedIds[0] ??
        storeState.selectedId;
      if (anchor === null) {
        selectionAnchorIdRef.current = targetId;
        setSelectedIdState(targetId);
        setSelectedIds([targetId]);
        return;
      }
      selectionAnchorIdRef.current = anchor;
      if (anchor === targetId) {
        setSelectedIdState(targetId);
        setSelectedIds([targetId]);
        return;
      }
      const anchorIdx = pool.findIndex((s) => s.id === anchor);
      const targetIdx = pool.findIndex((s) => s.id === targetId);
      if (anchorIdx === -1 || targetIdx === -1) {
        setSelectedIdState(targetId);
        setSelectedIds([anchor, targetId]);
        return;
      }
      const step = anchorIdx <= targetIdx ? 1 : -1;
      const rangeIds: number[] = [];
      for (
        let i = anchorIdx;
        step > 0 ? i <= targetIdx : i >= targetIdx;
        i += step
      ) {
        rangeIds.push(pool[i].id);
      }
      setSelectedIdState(targetId);
      setSelectedIds(rangeIds);
    },
    [selectionAnchorIdRef, setSelectedIdState, setSelectedIds]
  );

  const selectSessions = useCallback(
    (ids: number[]) => {
      if (ids.length === 0) {
        selectionAnchorIdRef.current = null;
        setSelectedIdState(null);
        setSelectedIds([]);
        return;
      }
      const uniqueIds = Array.from(new Set(ids));
      const currentSelectedId = useProxyStore.getState().selectedId;
      const nextPrimary =
        currentSelectedId !== null && uniqueIds.includes(currentSelectedId)
          ? currentSelectedId
          : uniqueIds[0];
      selectionAnchorIdRef.current = nextPrimary;
      setSelectedIdState(nextPrimary);
      setSelectedIds(uniqueIds);
    },
    [selectionAnchorIdRef, setSelectedIdState, setSelectedIds]
  );

  const compareWithSession = useCallback(
    (targetId: number) => {
      const storeState = useProxyStore.getState();
      const baseId = storeState.selectedIds[0] ?? storeState.selectedId;
      if (baseId === null || baseId === targetId) {
        setSelectedIdState(targetId);
        setSelectedIds([targetId]);
        return;
      }
      setSelectedIdState(targetId);
      setSelectedIds([baseId, targetId]);
    },
    [setSelectedIdState, setSelectedIds]
  );

  const setComparePairIds = useCallback(
    (leftId: number, rightId: number) => {
      if (leftId === rightId) {
        setSelectedIdState(leftId);
        setSelectedIds([leftId]);
        return;
      }
      setSelectedIdState(rightId);
      setSelectedIds([leftId, rightId]);
    },
    [setSelectedIdState, setSelectedIds]
  );

  const swapCompareSessions = useCallback(() => {
    setSelectedIds((prev) => {
      if (prev.length < 2) return prev;
      const next = [prev[1], prev[0], ...prev.slice(2)];
      setSelectedIdState(next[1]);
      return next;
    });
  }, [setSelectedIdState, setSelectedIds]);

  const annotateSessions = useCallback(
    async (
      ids: number[],
      comment: string | null,
      markedColor: string | null
    ) => {
      if (ids.length === 0) return;
      const updated = await proxyBridge.updateSessionAnnotations(
        ids,
        comment,
        markedColor
      );
      if (updated.length > 0) {
        const byId = new Map(updated.map((u) => [u.id, u]));
        setSessions((prev) => prev.map((s) => byId.get(s.id) ?? s));
      }
      const hasAnnotation = Boolean(comment?.trim() || markedColor?.trim());
      if (hasAnnotation) {
        showToast(
          ids.length === 1
            ? `Аннотация сохранена для сессии #${ids[0]}`
            : `Аннотация применена к сессиям: ${ids.length}`
        );
      } else {
        showToast(
          ids.length === 1
            ? `Метка и комментарий сессии #${ids[0]} очищены`
            : `Метки очищены (${ids.length} сессий)`
        );
      }
    },
    [setSessions, showToast]
  );

  const unmarkSessions = useCallback(
    async (ids: number[]) => {
      if (ids.length === 0) {
        showToast("Сначала выберите сессию в таблице трафика");
        return;
      }
      const currentSessions = useProxyStore.getState().sessions;
      const idSet = new Set(ids);
      const targets = currentSessions.filter((s) => idSet.has(s.id));
      const markedTargets = targets.filter((s) => Boolean(s.markedColor));
      if (markedTargets.length === 0) {
        showToast("У выбранных сессий нет цветовой метки");
        return;
      }

      // Group by existing comment so unmarking clears markedColor while keeping each session's comment intact
      const byComment = new Map<string, number[]>();
      for (const s of markedTargets) {
        const key = s.comment ?? "";
        const bucket = byComment.get(key);
        if (bucket) {
          bucket.push(s.id);
        } else {
          byComment.set(key, [s.id]);
        }
      }

      const allUpdated: SessionSummary[] = [];
      for (const [existingComment, bucketIds] of byComment.entries()) {
        const res = await proxyBridge.updateSessionAnnotations(
          bucketIds,
          existingComment || null,
          null
        );
        allUpdated.push(...res);
      }

      if (allUpdated.length > 0) {
        const byId = new Map(allUpdated.map((u) => [u.id, u]));
        setSessions((prev) => prev.map((s) => byId.get(s.id) ?? s));
      }

      showToast(
        markedTargets.length === 1
          ? `Цветовая метка сессии #${markedTargets[0].id} снята`
          : `Цветовые метки сняты (${markedTargets.length} сессий)`
      );
    },
    [setSessions, showToast]
  );

  const deleteSessions = useCallback(
    async (ids: number[]) => {
      if (ids.length === 0) return;
      const removeSet = new Set(ids);
      const filteredPool = getFilteredSessionsSnapshot();
      const currentSelectedId = useProxyStore.getState().selectedId;

      // Compute nearest surviving row in filteredSessions so keyboard navigation stays continuous
      let nextSelected: number | null = null;
      const firstRemovedIdx = filteredPool.findIndex((s) =>
        removeSet.has(s.id)
      );
      if (firstRemovedIdx !== -1) {
        for (let i = firstRemovedIdx + 1; i < filteredPool.length; i++) {
          if (!removeSet.has(filteredPool[i].id)) {
            nextSelected = filteredPool[i].id;
            break;
          }
        }
        if (nextSelected === null) {
          for (let i = firstRemovedIdx - 1; i >= 0; i--) {
            if (!removeSet.has(filteredPool[i].id)) {
              nextSelected = filteredPool[i].id;
              break;
            }
          }
        }
      } else if (currentSelectedId !== null && !removeSet.has(currentSelectedId)) {
        nextSelected = currentSelectedId;
      }

      try {
        await proxyBridge.deleteSessions(ids);
        pendingQueueRef.current = pendingQueueRef.current.filter(
          (s) => !removeSet.has(s.id)
        );
        setSessions((prev) => prev.filter((s) => !removeSet.has(s.id)));
        selectionAnchorIdRef.current = nextSelected;
        setSelectedIdState(nextSelected);
        setSelectedIds(nextSelected !== null ? [nextSelected] : []);
        if (nextSelected === null) {
          setSelectedDetail(null);
        }
        setDiffLeftDetail(null);
        setDiffRightDetail(null);
        void refreshStorageStats();

        showToast(
          ids.length === 1
            ? `Сессия #${ids[0]} удалена`
            : `Удалено сессий: ${ids.length}`
        );
      } catch (err) {
        showToast(
          `⚠️ Не удалось удалить сессии: ${
            err instanceof Error ? err.message : String(err)
          }`
        );
      }
    },
    [
      pendingQueueRef,
      refreshStorageStats,
      selectionAnchorIdRef,
      setDiffLeftDetail,
      setDiffRightDetail,
      setSelectedDetail,
      setSelectedIdState,
      setSelectedIds,
      setSessions,
      showToast,
    ]
  );

  const replaySessions = useCallback(
    async (ids: number[]) => {
      if (ids.length === 0) {
        showToast("Сначала выберите сессию для повтора (Replay)");
        return;
      }
      let replayedCount = 0;
      let lastDetail: SessionDetail | null = null;

      try {
        for (const id of ids) {
          const detail = await proxyBridge.getSessionDetail(id);
          if (!detail) continue;
          if (
            detail.summary.tlsBypassed ||
            detail.summary.method.toUpperCase() === "CONNECT"
          ) {
            continue;
          }

          let requestBodyBase64 = detail.requestBodyBase64 ?? "";
          let requestBodyText = detail.requestBodyText ?? "";
          if (
            (detail.requestBodyOffloaded ||
              (detail.bodyOffloaded &&
                !requestBodyBase64 &&
                !requestBodyText)) &&
            !requestBodyBase64
          ) {
            const loaded = await proxyBridge.loadSessionBody(id, false);
            requestBodyBase64 = loaded.bodyBase64 ?? "";
            requestBodyText = loaded.bodyText ?? "";
          }

          lastDetail = await proxyBridge.executeComposedRequest({
            method: detail.summary.method,
            url: detail.summary.url,
            headers: detail.requestHeaders.filter(
              (h) => h.name.toLowerCase() !== "content-length"
            ),
            body: requestBodyText,
            ...(requestBodyBase64 ? { bodyBase64: requestBodyBase64 } : {}),
            followRedirects: true,
          });
          replayedCount += 1;
        }

        if (replayedCount === 0) {
          showToast(
            "Выбранные туннели CONNECT / Passthrough нельзя повторить как HTTP-запрос"
          );
          return;
        }

        if (lastDetail) {
          showToast(
            replayedCount === 1
              ? `↻ Replay #${lastDetail.summary.id}: ${lastDetail.summary.method} ${lastDetail.summary.host}${lastDetail.summary.path} (${lastDetail.summary.status})`
              : `↻ Выполнено повторных запросов: ${replayedCount}`
          );
        }
      } catch (err) {
        showToast(
          `⚠️ Ошибка повторной отправки (Replay): ${
            err instanceof Error ? err.message : String(err)
          }`
        );
      }
    },
    [showToast]
  );

  const clearAllSessions = useCallback(async () => {
    await proxyBridge.clearSessions();
    pendingQueueRef.current = [];
    setSessions([]);
    selectionAnchorIdRef.current = null;
    setSelectedIdState(null);
    setSelectedIds([]);
    setSelectedDetail(null);
    setDiffLeftDetail(null);
    setDiffRightDetail(null);
    await refreshStorageStats();
    showToast("Cleared all captured sessions");
  }, [
    pendingQueueRef,
    refreshStorageStats,
    selectionAnchorIdRef,
    setDiffLeftDetail,
    setDiffRightDetail,
    setSelectedDetail,
    setSelectedIdState,
    setSelectedIds,
    setSessions,
    showToast,
  ]);

  const saveToSqlite = useCallback(async () => {
    const count = await proxyBridge.saveSessionsSqlite();
    await refreshStorageStats();
    showToast(`Persisted ${count.toLocaleString()} sessions to SQLite archive`);
  }, [refreshStorageStats, showToast]);

  const loadFromSqlite = useCallback(async () => {
    const loaded = await proxyBridge.loadSessionsSqlite();
    const limit = sessionRetentionLimitRef.current;
    const next = loaded.slice();
    if (limit && next.length > limit) {
      next.splice(0, next.length - limit);
    }
    setSessions(next);
    if (next.length > 0 && useProxyStore.getState().selectedId === null) {
      setSelectedId(next[0].id);
    }
    await refreshStorageStats();
    showToast(`Loaded ${next.length.toLocaleString()} sessions from SQLite`);
  }, [
    refreshStorageStats,
    sessionRetentionLimitRef,
    setSelectedId,
    setSessions,
    showToast,
  ]);

  const mergeImportedSummaries = useCallback(
    (imported: SessionSummary[]) => {
      if (imported.length === 0) return;
      const prev = useProxyStore.getState().sessions;
      const indexById = new Map<number, number>();
      const next = prev.slice();
      for (let i = 0; i < next.length; i++) {
        indexById.set(next[i].id, i);
      }
      for (const item of imported) {
        const idx = indexById.get(item.id);
        if (idx !== undefined) {
          next[idx] = item;
        } else {
          indexById.set(item.id, next.length);
          next.push(item);
        }
      }
      const limit = sessionRetentionLimitRef.current;
      if (limit && next.length > limit) {
        next.splice(0, next.length - limit);
      }
      const survivingIds = new Set(next.map((item) => item.id));
      const firstSurviving = imported.find((item) => survivingIds.has(item.id));
      setSessions(next);
      if (firstSurviving) {
        setSelectedId(firstSurviving.id);
      }
    },
    [sessionRetentionLimitRef, setSelectedId, setSessions]
  );

  const exportSessionsWithDialog = useCallback(
    async (
      targetSessionIds: number[],
      forcedFormat?: "har" | "saz" | "json" | "raw",
      sanitization?: SanitizationOptions | null,
      includeEvictedSqlite = false
    ): Promise<boolean> => {
      try {
        const stamp = new Date()
          .toISOString()
          .replace(/[:.]/g, "-")
          .slice(0, 19);
        const suffix = sanitization ? "_sanitized" : "";

        let filters: FileDialogFilter[];
        let defaultName: string;

        if (forcedFormat === "har") {
          filters = [
            { name: "HTTP Archive 1.2 (*.har)", extensions: ["har"] },
            { name: "All Files (*.*)", extensions: ["*"] },
          ];
          defaultName =
            targetSessionIds.length === 1
              ? `session_${targetSessionIds[0]}${suffix}.har`
              : targetSessionIds.length > 1
                ? `fluxproxy_selected_${targetSessionIds.length}${suffix}.har`
                : `fluxproxy_capture_${stamp}${suffix}.har`;
        } else if (forcedFormat === "saz") {
          filters = [
            { name: "Fiddler Session Archive (*.saz)", extensions: ["saz"] },
            { name: "All Files (*.*)", extensions: ["*"] },
          ];
          defaultName =
            targetSessionIds.length === 1
              ? `session_${targetSessionIds[0]}${suffix}.saz`
              : targetSessionIds.length > 1
                ? `fluxproxy_selected_${targetSessionIds.length}${suffix}.saz`
                : `fluxproxy_capture_${stamp}${suffix}.saz`;
        } else if (forcedFormat === "raw") {
          filters = [
            { name: "Raw HTTP Message (*.txt)", extensions: ["txt"] },
            { name: "All Files (*.*)", extensions: ["*"] },
          ];
          defaultName =
            targetSessionIds.length === 1
              ? `session_${targetSessionIds[0]}_raw${suffix}.txt`
              : `sessions_raw_${targetSessionIds.length || "all"}${suffix}.txt`;
        } else if (forcedFormat === "json") {
          filters = [
            { name: "JSON Sessions Archive (*.json)", extensions: ["json"] },
            { name: "All Files (*.*)", extensions: ["*"] },
          ];
          defaultName = `fluxproxy_capture_${stamp}${suffix}.json`;
        } else {
          filters = [
            { name: "HTTP Archive 1.2 (*.har)", extensions: ["har"] },
            { name: "Fiddler Session Archive (*.saz)", extensions: ["saz"] },
            { name: "JSON Sessions Archive (*.json)", extensions: ["json"] },
            { name: "All Files (*.*)", extensions: ["*"] },
          ];
          defaultName =
            targetSessionIds.length > 0
              ? `fluxproxy_selected_${targetSessionIds.length}${suffix}.har`
              : `fluxproxy_capture_${stamp}${suffix}.har`;
        }

        const titlePrefix = sanitization ? "Export Sanitized" : "Save";
        const chosenPath = await proxyBridge.pickSaveFileDialog({
          title:
            targetSessionIds.length > 0
              ? `${titlePrefix} Selected Sessions (${targetSessionIds.length})`
              : `${titlePrefix} All Sessions As`,
          defaultName,
          filters,
        });
        if (!chosenPath) return false;

        const lowerPath = chosenPath.toLowerCase();
        const resolvedFormat =
          forcedFormat ??
          (lowerPath.endsWith(".saz")
            ? "saz"
            : lowerPath.endsWith(".json")
              ? "json"
              : lowerPath.endsWith(".txt")
                ? "raw"
                : "har");

        const savedCount = await proxyBridge.exportSessionsFile(
          targetSessionIds,
          resolvedFormat,
          chosenPath,
          sanitization,
          includeEvictedSqlite
        );
        const baseName = chosenPath.split(/[\\/]/).pop() ?? chosenPath;
        showToast(
          sanitization
            ? `🛡️ Санитизированный экспорт: ${savedCount.toLocaleString()} → ${baseName}`
            : `💾 Сохранено сессий: ${savedCount.toLocaleString()} → ${baseName}`
        );
        return true;
      } catch (err) {
        showToast(
          `⚠️ Ошибка экспорта: ${err instanceof Error ? err.message : String(err)}`
        );
        return false;
      }
    },
    [showToast]
  );

  const exportAllSessionsAs = useCallback(
    async (forcedFormat?: "har" | "saz" | "json") => {
      if (useProxyStore.getState().sessions.length === 0) {
        showToast("⚠️ Нет захваченных сессий для сохранения");
        return;
      }
      await exportSessionsWithDialog([], forcedFormat);
    },
    [exportSessionsWithDialog, showToast]
  );

  const exportSelectedSessionsAs = useCallback(
    async (
      explicitIds?: number[],
      forcedFormat?: "har" | "saz" | "json" | "raw"
    ) => {
      const storeState = useProxyStore.getState();
      const ids =
        explicitIds && explicitIds.length > 0
          ? explicitIds
          : storeState.selectedIds.length > 0
            ? storeState.selectedIds
            : storeState.selectedId !== null
              ? [storeState.selectedId]
              : [];
      if (ids.length === 0) {
        showToast("⚠️ Выделите хотя бы одну сессию для экспорта");
        return;
      }
      await exportSessionsWithDialog(ids, forcedFormat);
    },
    [exportSessionsWithDialog, showToast]
  );

  const exportSanitizedSessions = useCallback(
    async (
      targetSessionIds: number[],
      format: "har" | "saz" | "json" | "raw",
      sanitization: SanitizationOptions,
      includeEvictedSqlite = false
    ): Promise<boolean> => {
      const storeState = useProxyStore.getState();
      const archivedSessions = storeState.storageStats.archivedSessions ?? 0;
      if (
        storeState.sessions.length === 0 &&
        !(includeEvictedSqlite && targetSessionIds.length === 0 && archivedSessions > 0)
      ) {
        showToast("⚠️ Нет захваченных сессий для экспорта");
        return false;
      }
      return exportSessionsWithDialog(
        targetSessionIds,
        format,
        sanitization,
        includeEvictedSqlite
      );
    },
    [exportSessionsWithDialog, showToast]
  );

  const importArchiveFromPath = useCallback(
    async (filePath: string) => {
      try {
        const imported = await proxyBridge.importSessionsFile(filePath);
        mergeImportedSummaries(imported);
        await refreshStorageStats();
        const baseName = filePath.split(/[\\/]/).pop() ?? filePath;
        showToast(
          imported.length > 0
            ? `📂 Импортировано сессий: ${imported.length.toLocaleString()} из ${baseName}`
            : `ℹ️ В архиве ${baseName} не найдено сессий`
        );
      } catch (err) {
        showToast(
          `⚠️ Ошибка импорта архива: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    },
    [mergeImportedSummaries, refreshStorageStats, showToast]
  );

  const importArchiveFromDroppedFile = useCallback(
    async (file: File) => {
      try {
        const bytes = new Uint8Array(await file.arrayBuffer());
        const imported = await proxyBridge.importSessionsBytes(file.name, bytes);
        mergeImportedSummaries(imported);
        await refreshStorageStats();
        showToast(
          imported.length > 0
            ? `📂 Импортировано сессий: ${imported.length.toLocaleString()} из ${file.name}`
            : `ℹ️ В файле ${file.name} не найдено сессий`
        );
      } catch (err) {
        showToast(
          `⚠️ Ошибка импорта ${file.name}: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    },
    [mergeImportedSummaries, refreshStorageStats, showToast]
  );

  const importArchiveDialog = useCallback(async () => {
    try {
      const chosenPath = await proxyBridge.pickOpenFileDialog({
        title: "Open / Import Traffic Archive (.har, .saz, .json)",
        filters: [
          {
            name: "Traffic Archives (*.har, *.saz, *.json)",
            extensions: ["har", "saz", "json"],
          },
          { name: "HTTP Archive 1.2 (*.har)", extensions: ["har"] },
          { name: "Fiddler Session Archive (*.saz)", extensions: ["saz"] },
          { name: "JSON Sessions (*.json)", extensions: ["json"] },
          { name: "All Files (*.*)", extensions: ["*"] },
        ],
      });
      if (!chosenPath) return;
      await importArchiveFromPath(chosenPath);
    } catch (err) {
      showToast(
        `⚠️ Ошибка открытия диалога: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }, [importArchiveFromPath, showToast]);

  const saveSessionBodyAs = useCallback(
    async (sessionId: number, isResponse: boolean) => {
      try {
        const storeState = useProxyStore.getState();
        let detail =
          storeState.selectedDetail &&
          storeState.selectedDetail.summary.id === sessionId
            ? storeState.selectedDetail
            : null;
        if (!detail) {
          detail = await proxyBridge.getSessionDetail(sessionId);
        }

        let mimeType: string | null = null;
        if (detail) {
          if (isResponse) {
            mimeType =
              detail.summary.contentType ||
              detail.responseHeaders.find(
                (h) => h.name.toLowerCase() === "content-type"
              )?.value ||
              null;
          } else {
            mimeType =
              detail.requestHeaders.find(
                (h) => h.name.toLowerCase() === "content-type"
              )?.value ?? null;
          }
        } else if (isResponse) {
          const summary = findSessionById(
            storeState.sessions,
            storeState.sessionIndexById,
            sessionId
          );
          mimeType = summary?.contentType ?? null;
        }

        const { fileName, ext } = suggestSessionBodyFileName(
          sessionId,
          isResponse,
          mimeType
        );
        const chosenPath = await proxyBridge.pickSaveFileDialog({
          title: isResponse
            ? `Save Response Body (#${sessionId})`
            : `Save Request Body (#${sessionId})`,
          defaultName: fileName,
          filters: [
            {
              name: `${ext.toUpperCase()} Payload (*.${ext})`,
              extensions: [ext],
            },
            { name: "All Files (*.*)", extensions: ["*"] },
          ],
        });
        if (!chosenPath) return;

        const writtenBytes = await proxyBridge.saveSessionBodyFile(
          sessionId,
          isResponse,
          chosenPath
        );
        const baseName = chosenPath.split(/[\\/]/).pop() ?? chosenPath;
        showToast(
          `💾 Сохранено тело ${isResponse ? "ответа" : "запроса"} #${sessionId}: ${baseName} (${formatBytes(writtenBytes)})`
        );
      } catch (err) {
        showToast(
          `⚠️ Не удалось сохранить тело сессии: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    },
    [showToast]
  );

  const generateStress10k = useCallback(async () => {
    try {
      const generatedCount = await proxyBridge.generateStressTestSessions(
        10_000
      );
      await refreshStorageStats();
      const modeLabel = isTauriRuntime()
        ? "Tauri Rust TrafficStore"
        : "Preview Simulator";
      showToast(
        `⚡ [${modeLabel}] Сгенерировано ${generatedCount.toLocaleString()} сессий — проверьте плавность 60fps скролла`
      );
    } catch (err) {
      showToast(
        `⚠️ Ошибка генерации стресс-сессий: ${
          err instanceof Error ? err.message : String(err)
        }`
      );
    }
  }, [refreshStorageStats, showToast]);

  return {
    toggleSessionSelection,
    selectSessionRange,
    selectSessions,
    compareWithSession,
    setComparePairIds,
    swapCompareSessions,
    annotateSessions,
    unmarkSessions,
    deleteSessions,
    replaySessions,
    clearAllSessions,
    saveToSqlite,
    loadFromSqlite,
    exportAllSessionsAs,
    exportSelectedSessionsAs,
    exportSanitizedSessions,
    importArchiveDialog,
    importArchiveFromPath,
    importArchiveFromDroppedFile,
    saveSessionBodyAs,
    generateStress10k,
  };
}
