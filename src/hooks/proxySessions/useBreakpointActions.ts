import { useCallback, type MutableRefObject } from "react";
import { proxyBridge } from "../../lib/tauriBridge";
import { LS_BREAKPOINT_CFG_KEY, useProxyStore } from "../../stores/proxyStore";
import type {
  BreakpointAction,
  BreakpointConfig,
  BreakpointResolution,
  PausedBreakpointItem,
} from "../../types/proxy";

export interface UseBreakpointActionsOptions {
  breakpointConfigRef: MutableRefObject<BreakpointConfig>;
  setBreakpointConfig: (
    updater: BreakpointConfig | ((prev: BreakpointConfig) => BreakpointConfig)
  ) => void;
  setPausedBreakpoints: (
    updater:
      | PausedBreakpointItem[]
      | ((prev: PausedBreakpointItem[]) => PausedBreakpointItem[])
  ) => void;
  showToast: (msg: string) => void;
}

export function useBreakpointActions({
  breakpointConfigRef,
  setBreakpointConfig,
  setPausedBreakpoints,
  showToast,
}: UseBreakpointActionsOptions) {
  const updateBreakpointConfig = useCallback(
    async (next: BreakpointConfig) => {
      breakpointConfigRef.current = next;
      setBreakpointConfig(next);
      try {
        window.localStorage.setItem(
          LS_BREAKPOINT_CFG_KEY,
          JSON.stringify({
            ...next,
            breakBeforeRequest: false,
            breakAfterResponse: false,
          })
        );
      } catch {
        // ignore storage errors
      }
      const saved = await proxyBridge.updateBreakpointConfig(next);
      breakpointConfigRef.current = saved;
      setBreakpointConfig(saved);
      return saved;
    },
    [breakpointConfigRef, setBreakpointConfig]
  );

  const toggleBreakBeforeRequest = useCallback(async () => {
    const curr = breakpointConfigRef.current;
    const nextVal = !curr.breakBeforeRequest;
    await updateBreakpointConfig({
      ...curr,
      breakBeforeRequest: nextVal,
    });
    showToast(
      nextVal
        ? "⏸ Break on Request АКТИВЕН (F11) — входящие запросы ставятся на паузу до отправки на сервер"
        : "▶ Break on Request отключён (F11)"
    );
  }, [breakpointConfigRef, showToast, updateBreakpointConfig]);

  const toggleBreakAfterResponse = useCallback(async () => {
    const curr = breakpointConfigRef.current;
    const nextVal = !curr.breakAfterResponse;
    await updateBreakpointConfig({
      ...curr,
      breakAfterResponse: nextVal,
    });
    showToast(
      nextVal
        ? "⏸ Break on Response АКТИВЕН (Alt+F11) — ответы сервера перехватываются до возврата в браузер"
        : "▶ Break on Response отключён (Alt+F11)"
    );
  }, [breakpointConfigRef, showToast, updateBreakpointConfig]);

  const disableAllBreakpoints = useCallback(async () => {
    const curr = breakpointConfigRef.current;
    await updateBreakpointConfig({
      ...curr,
      breakBeforeRequest: false,
      breakAfterResponse: false,
      rules: curr.rules.map((r) => ({ ...r, enabled: false })),
    });
    const resumed = await proxyBridge.resumeAllBreakpoints("continue");
    showToast(
      resumed > 0
        ? `Все точки останова сняты (Shift+F11) • Продолжено запросов: ${resumed}`
        : "Все глобальные и условные точки останова отключены (Shift+F11)"
    );
  }, [breakpointConfigRef, showToast, updateBreakpointConfig]);

  const applyQuickExecBpu = useCallback(
    async (stage: "request" | "response", rawPattern: string) => {
      const clean = rawPattern.trim();
      const curr = breakpointConfigRef.current;
      const cmdName = stage === "request" ? "bpu" : "bpafter";

      if (!clean) {
        const remaining = curr.rules.filter(
          (r) => r.stage !== stage && r.stage !== "both"
        );
        await updateBreakpointConfig({
          ...curr,
          breakBeforeRequest:
            stage === "request" ? false : curr.breakBeforeRequest,
          breakAfterResponse:
            stage === "response" ? false : curr.breakAfterResponse,
          rules: remaining,
        });
        showToast(
          `Команда ${cmdName}: все условные точки останова (${stage === "request" ? "Before Request" : "After Response"}) очищены`
        );
        return;
      }

      const existingIdx = curr.rules.findIndex(
        (r) =>
          r.stage === stage &&
          r.urlPattern.toLowerCase() === clean.toLowerCase()
      );
      const nextRules = curr.rules.slice();
      if (existingIdx >= 0) {
        nextRules[existingIdx] = { ...nextRules[existingIdx], enabled: true };
      } else {
        nextRules.unshift({
          id: `bp-rule-${Date.now()}`,
          enabled: true,
          name: `${cmdName} ${clean}`,
          stage,
          urlPattern: clean,
          methodFilter: null,
        });
      }

      await updateBreakpointConfig({
        ...curr,
        rules: nextRules,
      });
      showToast(
        `⏸ Установлена точка останова ${cmdName} «${clean}» (${stage === "request" ? "Before Request" : "After Response"})`
      );
    },
    [breakpointConfigRef, showToast, updateBreakpointConfig]
  );

  const resolvePausedBreakpoint = useCallback(
    async (resolution: BreakpointResolution) => {
      const ok = await proxyBridge.resolveBreakpoint(resolution);
      const updated = await proxyBridge.listPausedBreakpoints();
      setPausedBreakpoints(updated);
      if (ok) {
        showToast(
          resolution.action === "abort"
            ? "⛔ Запрос прерван на точке останова (Aborted)"
            : "▶ Пакет отправлен дальше с вашими правками (Continue)"
        );
      }
      return ok;
    },
    [setPausedBreakpoints, showToast]
  );

  const resumeAllBreakpoints = useCallback(
    async (action: BreakpointAction = "continue") => {
      const count = await proxyBridge.resumeAllBreakpoints(action);
      setPausedBreakpoints([]);
      if (count > 0) {
        showToast(
          action === "abort"
            ? `⛔ Прервано ожидающих пакетов: ${count}`
            : `▶ Продолжено ожидающих пакетов: ${count}`
        );
      }
    },
    [setPausedBreakpoints, showToast]
  );

  // Read paused breakpoints getter convenience is kept on parent store
  void useProxyStore;

  return {
    updateBreakpointConfig,
    toggleBreakBeforeRequest,
    toggleBreakAfterResponse,
    disableAllBreakpoints,
    applyQuickExecBpu,
    resolvePausedBreakpoint,
    resumeAllBreakpoints,
  };
}
