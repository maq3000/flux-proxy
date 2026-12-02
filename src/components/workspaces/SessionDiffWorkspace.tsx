import React, { useCallback, useEffect, useState } from "react";
import { useTheme } from "../../hooks/useTheme";
import { proxyBridge } from "../../lib/tauriBridge";
import { getFilteredSessionsSnapshot } from "../../lib/trafficFilter";
import { useFilterStore } from "../../stores/filterStore";
import { findSessionById, useProxyStore } from "../../stores/proxyStore";
import type { SessionDetail, SessionSummary } from "../../types/proxy";
import type { SessionDiffViewState } from "../SessionDiffView";

const SessionDiffView = React.lazy(() =>
  import("../SessionDiffView").then((m) => ({
    default: m.SessionDiffView,
  }))
);

export interface SessionDiffWorkspaceProps {
  isActive: boolean;
  visited: boolean;
  diffTabPairIds: [number, number] | null;
  setDiffTabPairIds: React.Dispatch<
    React.SetStateAction<[number, number] | null>
  >;
  onBackToTraffic: () => void;
  onSelectPair: (leftId: number, rightId: number) => void;
  onSwapPair: () => void;
  onAnnotateSession: (id: number) => void;
  onNotify: (msg: string) => void;
}

const DEFAULT_DIFF_VIEW_STATE: SessionDiffViewState = {
  activeTab: "full",
  sortKeysAndHeaders: true,
  ignoreVolatileHeaders: true,
  sideBySide: true,
  wordWrap: "on",
};

function resolveCurrentDiffSessionsPool(): SessionSummary[] {
  const all = useProxyStore.getState().sessions;
  const filtered = getFilteredSessionsSnapshot();
  return filtered.length >= 2 ? filtered : all;
}

interface SessionDiffDetailsPair {
  left: SessionDetail | null;
  right: SessionDetail | null;
}

const SessionDiffActivePane: React.FC<
  Omit<SessionDiffWorkspaceProps, "visited" | "isActive" | "setDiffTabPairIds"> & {
    diffTabDetails: SessionDiffDetailsPair;
    setDiffTabDetails: React.Dispatch<
      React.SetStateAction<SessionDiffDetailsPair>
    >;
    diffViewState: SessionDiffViewState;
    onDiffViewStateChange: (patch: Partial<SessionDiffViewState>) => void;
  }
> = ({
  diffTabPairIds,
  diffTabDetails,
  setDiffTabDetails,
  diffViewState,
  onDiffViewStateChange,
  onBackToTraffic,
  onSelectPair,
  onSwapPair,
  onAnnotateSession,
  onNotify,
}) => {
  const { resolvedTheme } = useTheme();
  const [sessionsPool, setSessionsPool] = useState<SessionSummary[]>(() =>
    resolveCurrentDiffSessionsPool()
  );

  // Only mirror `sessions` while the Diff pane is mounted (active) so background capture stays isolated to TrafficWorkspace.
  useEffect(() => {
    setSessionsPool(resolveCurrentDiffSessionsPool());
    const unsubProxy = useProxyStore.subscribe((state, prevState) => {
      if (state.sessions !== prevState.sessions) {
        setSessionsPool(resolveCurrentDiffSessionsPool());
      }
    });
    const unsubFilter = useFilterStore.subscribe((state, prevState) => {
      if (
        state.filterQuery !== prevState.filterQuery ||
        state.useRegex !== prevState.useRegex ||
        state.quickCategory !== prevState.quickCategory ||
        state.matrixEnabled !== prevState.matrixEnabled ||
        state.filterRules !== prevState.filterRules ||
        state.thresholds !== prevState.thresholds ||
        state.hostListFilter !== prevState.hostListFilter
      ) {
        setSessionsPool(resolveCurrentDiffSessionsPool());
      }
    });
    return () => {
      unsubProxy();
      unsubFilter();
    };
  }, []);

  // Load details on-demand while active when not already provided by store or preserved state
  useEffect(() => {
    if (!diffTabPairIds) {
      setDiffTabDetails({ left: null, right: null });
      return;
    }
    const [leftId, rightId] = diffTabPairIds;
    const storeState = useProxyStore.getState();
    if (
      storeState.diffLeftDetail?.summary.id === leftId &&
      storeState.diffRightDetail?.summary.id === rightId
    ) {
      setDiffTabDetails({
        left: storeState.diffLeftDetail,
        right: storeState.diffRightDetail,
      });
      return;
    }
    if (
      diffTabDetails.left?.summary.id === leftId &&
      diffTabDetails.right?.summary.id === rightId
    ) {
      return;
    }
    let active = true;
    void Promise.all([
      proxyBridge.getSessionDetail(leftId),
      proxyBridge.getSessionDetail(rightId),
    ])
      .then(([left, right]) => {
        if (!active) return;
        setDiffTabDetails({ left, right });
      })
      .catch(() => {
        if (!active) return;
        setDiffTabDetails({ left: null, right: null });
      });
    return () => {
      active = false;
    };
  }, [
    diffTabPairIds,
    diffTabDetails.left?.summary.id,
    diffTabDetails.right?.summary.id,
    setDiffTabDetails,
  ]);

  const diffLeftDetail = useProxyStore((s) =>
    diffTabPairIds && s.diffLeftDetail?.summary.id === diffTabPairIds[0]
      ? s.diffLeftDetail
      : null
  );
  const diffRightDetail = useProxyStore((s) =>
    diffTabPairIds && s.diffRightDetail?.summary.id === diffTabPairIds[1]
      ? s.diffRightDetail
      : null
  );

  const resolvedLeftDetail = diffLeftDetail ?? diffTabDetails.left;
  const resolvedRightDetail = diffRightDetail ?? diffTabDetails.right;

  return (
    <div className="flex h-full w-full flex-col overflow-hidden">
      <React.Suspense
        fallback={
          <div className="flex flex-1 items-center justify-center text-xs text-muted">
            Loading Session Diff...
          </div>
        }
      >
        <SessionDiffView
          leftDetail={resolvedLeftDetail}
          rightDetail={resolvedRightDetail}
          sessions={sessionsPool}
          resolvedTheme={resolvedTheme}
          defaultSideBySide
          showSectionHeader
          viewState={diffViewState}
          onViewStateChange={onDiffViewStateChange}
          onBackToTraffic={onBackToTraffic}
          onSelectPair={onSelectPair}
          onSwapPair={onSwapPair}
          onAnnotateSession={onAnnotateSession}
          onNotify={onNotify}
        />
      </React.Suspense>
    </div>
  );
};

const SessionDiffWorkspaceInner: React.FC<
  Omit<SessionDiffWorkspaceProps, "visited">
> = ({
  isActive,
  diffTabPairIds,
  setDiffTabPairIds,
  onBackToTraffic,
  onSelectPair,
  onSwapPair,
  onAnnotateSession,
  onNotify,
}) => {
  const [diffTabDetails, setDiffTabDetails] = useState<SessionDiffDetailsPair>({
    left: null,
    right: null,
  });
  const [diffViewState, setDiffViewState] = useState<SessionDiffViewState>(
    DEFAULT_DIFF_VIEW_STATE
  );

  const handleDiffViewStateChange = useCallback(
    (patch: Partial<SessionDiffViewState>) => {
      setDiffViewState((prev) => ({ ...prev, ...patch }));
    },
    []
  );

  // Clear saved Session Diff pair only if either session was removed/cleared (O(1) map lookup)
  useEffect(() => {
    if (!diffTabPairIds) return;
    const checkPairExists = () => {
      const state = useProxyStore.getState();
      const [leftId, rightId] = diffTabPairIds;
      const hasLeft = Boolean(
        findSessionById(state.sessions, state.sessionIndexById, leftId)
      );
      const hasRight = Boolean(
        findSessionById(state.sessions, state.sessionIndexById, rightId)
      );
      if (!hasLeft || !hasRight) {
        setDiffTabPairIds(null);
        setDiffTabDetails({ left: null, right: null });
      }
    };
    checkPairExists();
    return useProxyStore.subscribe((state, prevState) => {
      if (state.sessions !== prevState.sessions) {
        checkPairExists();
      }
    });
  }, [diffTabPairIds, setDiffTabPairIds]);

  // Unmount SessionDiffView completely while inactive to eliminate DOM/subscription overhead
  if (!isActive) {
    return null;
  }

  return (
    <SessionDiffActivePane
      diffTabPairIds={diffTabPairIds}
      diffTabDetails={diffTabDetails}
      setDiffTabDetails={setDiffTabDetails}
      diffViewState={diffViewState}
      onDiffViewStateChange={handleDiffViewStateChange}
      onBackToTraffic={onBackToTraffic}
      onSelectPair={onSelectPair}
      onSwapPair={onSwapPair}
      onAnnotateSession={onAnnotateSession}
      onNotify={onNotify}
    />
  );
};

export const SessionDiffWorkspace: React.FC<SessionDiffWorkspaceProps> = ({
  visited,
  ...rest
}) => {
  if (!visited) return null;
  return <SessionDiffWorkspaceInner {...rest} />;
};
