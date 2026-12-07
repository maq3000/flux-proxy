import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_BREAKPOINT_CONFIG,
  DEFAULT_THROTTLE_CONFIG,
} from "../types/proxy";
import { createDefaultMockStatus } from "../test/mockProxyBridge";

vi.mock("../lib/monaco", () => ({
  FLUX_MONACO_THEME: "fluxproxy-active",
  getMonacoThemeName: () => "fluxproxy-active",
  syncMonacoTheme: vi.fn(),
}));

import { ResetSettingsConfirmDialog } from "./ResetSettingsConfirmDialog";
import { CommandPaletteContainer } from "./workspaces/CommandPaletteContainer";

describe("ResetSettingsConfirmDialog & Command Palette reset flow (ADR-12)", () => {
  beforeEach(() => {
    if (typeof window.ResizeObserver === "undefined") {
      window.ResizeObserver = class ResizeObserver {
        observe() {}
        unobserve() {}
        disconnect() {}
      };
    }
    if (typeof Element.prototype.scrollIntoView !== "function") {
      Element.prototype.scrollIntoView = vi.fn();
    }
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("uses native <dialog> without autofocus, focuses Отмена by default, and supports jsdom open fallback", () => {
    const confirmSpy = vi
      .spyOn(window, "confirm")
      .mockImplementation(() => true);
    const onCancel = vi.fn();
    const onConfirm = vi.fn();

    render(
      <ResetSettingsConfirmDialog
        open={true}
        userPresetsCount={3}
        autoResponderRulesCount={2}
        onCancel={onCancel}
        onConfirm={onConfirm}
      />
    );

    const dialog = screen.getByRole("dialog", { hidden: true });
    expect(dialog.tagName).toBe("DIALOG");
    expect(dialog.hasAttribute("open")).toBe(true);

    const heading = screen.getByRole("heading", {
      level: 1,
      name: /Подтверждение сброса настроек/i,
      hidden: true,
    });
    expect(dialog.getAttribute("aria-labelledby")).toBe(heading.id);
    expect(dialog.getAttribute("role")).toBeNull();

    const cancelBtn = screen.getByRole("button", {
      name: "Отмена",
      hidden: true,
    });
    expect(cancelBtn.hasAttribute("autofocus")).toBe(false);
    expect(document.activeElement).toBe(cancelBtn);
    expect(screen.getByText(/\(3\)/)).toBeTruthy();
    expect(screen.getByText(/\(2\)/)).toBeTruthy();
    expect(confirmSpy).not.toHaveBeenCalled();
  });

  it("calls showModal/close when supported, clears dialog.returnValue on close once, and guards async confirm + Esc", async () => {
    const originalShowModal = HTMLDialogElement.prototype.showModal;
    const originalClose = HTMLDialogElement.prototype.close;

    const showModalSpy = vi.fn(function (this: HTMLDialogElement) {
      this.setAttribute("open", "");
    });
    const closeSpy = vi.fn(function (this: HTMLDialogElement) {
      this.removeAttribute("open");
      this.dispatchEvent(new Event("close"));
    });

    HTMLDialogElement.prototype.showModal = showModalSpy;
    HTMLDialogElement.prototype.close = closeSpy;

    try {
      const onCancel = vi.fn();
      let resolveReset!: () => void;
      const onConfirm = vi.fn(
        () =>
          new Promise<void>((resolve) => {
            resolveReset = resolve;
          })
      );

      const { rerender } = render(
        <ResetSettingsConfirmDialog
          open={true}
          userPresetsCount={1}
          autoResponderRulesCount={4}
          onCancel={onCancel}
          onConfirm={onConfirm}
        />
      );

      expect(showModalSpy).toHaveBeenCalledTimes(1);

      const confirmBtn = screen.getByRole("button", {
        name: /Сбросить к дефолтам/i,
      });
      const cancelBtn = screen.getByRole("button", { name: "Отмена" });

      fireEvent.click(confirmBtn);
      await waitFor(() => {
        expect(screen.getByRole("button", { name: /Сброс\.\.\./i })).toBeTruthy();
      });

      // Duplicate clicks & Esc (`cancel`) must be blocked while resetting
      expect(confirmBtn.hasAttribute("disabled")).toBe(true);
      expect(cancelBtn.hasAttribute("disabled")).toBe(true);
      fireEvent.click(confirmBtn);
      expect(onConfirm).toHaveBeenCalledTimes(1);

      const dialog = screen.getByRole("dialog") as HTMLDialogElement;
      const cancelEv = new Event("cancel", { cancelable: true });
      dialog.dispatchEvent(cancelEv);
      expect(cancelEv.defaultPrevented).toBe(true);
      expect(onCancel).not.toHaveBeenCalled();

      // Finish reset
      resolveReset();
      await waitFor(() => {
        expect(confirmBtn.hasAttribute("disabled")).toBe(false);
      });

      // Close event clears returnValue and invokes onCancel once; programmatic open=false must not re-fire
      dialog.returnValue = "confirmed";
      fireEvent(dialog, new Event("close"));
      expect(dialog.returnValue).toBe("");
      expect(onCancel).toHaveBeenCalledTimes(1);

      rerender(
        <ResetSettingsConfirmDialog
          open={false}
          userPresetsCount={1}
          autoResponderRulesCount={4}
          onCancel={onCancel}
          onConfirm={onConfirm}
        />
      );
      expect(onCancel).toHaveBeenCalledTimes(1);
    } finally {
      cleanup();
      HTMLDialogElement.prototype.showModal = originalShowModal;
      HTMLDialogElement.prototype.close = originalClose;
    }
  });

  it("triggers onRequestResetAllSettings from CommandPaletteContainer without calling window.confirm", async () => {
    const confirmSpy = vi
      .spyOn(window, "confirm")
      .mockImplementation(() => true);
    const onRequestResetAllSettings = vi.fn();
    const onClose = vi.fn();

    const originalShowModal = HTMLDialogElement.prototype.showModal;
    const originalClose = HTMLDialogElement.prototype.close;
    HTMLDialogElement.prototype.showModal = vi.fn(function (
      this: HTMLDialogElement
    ) {
      this.setAttribute("open", "");
    });
    HTMLDialogElement.prototype.close = vi.fn(function (
      this: HTMLDialogElement
    ) {
      this.removeAttribute("open");
    });

    try {
      render(
      <CommandPaletteContainer
        open={true}
        onClose={onClose}
        status={createDefaultMockStatus()}
        selectedId={null}
        effectiveSelectedIds={[]}
        activePresetId={null}
        activeFilterBadgeCount={0}
        activeTargetHostsCount={0}
        enabledTlsBypassCount={0}
        compiledHostListActiveCount={0}
        isForceNoCacheActive={false}
        breakpointConfig={structuredClone(DEFAULT_BREAKPOINT_CONFIG)}
        pausedBreakpoints={[]}
        dropNonMatching={false}
        sessionRetentionLimit={10_000}
        trafficViewMode="grid"
        activeHostRemapCount={0}
        upstreamProxyActiveLabel={null}
        throttleConfig={{ ...DEFAULT_THROTTLE_CONFIG }}
        toggleProxy={vi.fn().mockResolvedValue(undefined)}
        handleSelectAllSessions={vi.fn()}
        replaySessions={vi.fn().mockResolvedValue(undefined)}
        loadSessionIntoComposer={vi.fn().mockResolvedValue(undefined)}
        deleteSessions={vi.fn().mockResolvedValue(undefined)}
        clearAllSessions={vi.fn().mockResolvedValue(undefined)}
        copySessionAsCurl={vi.fn().mockResolvedValue(undefined)}
        openCodeGeneratorForSession={vi.fn().mockResolvedValue(undefined)}
        openDiffWithPairSmart={vi.fn()}
        openAnnotationFor={vi.fn()}
        unmarkSessions={vi.fn().mockResolvedValue(undefined)}
        setActiveSection={vi.fn()}
        setQuickCategory={vi.fn()}
        handleInspectInHex={vi.fn()}
        handleOpenStatistics={vi.fn()}
        openTrafficStatisticsModal={vi.fn()}
        handleSetTrafficViewMode={vi.fn()}
        handleResetPanelLayout={vi.fn()}
        setShortcutsModalOpen={vi.fn()}
        openPreferencesAt={vi.fn()}
        openTextWizardAt={vi.fn()}
        toggleBreakBeforeRequest={vi.fn().mockResolvedValue(undefined)}
        toggleBreakAfterResponse={vi.fn().mockResolvedValue(undefined)}
        openBreakpointsAt={vi.fn()}
        disableAllBreakpoints={vi.fn().mockResolvedValue(undefined)}
        applyQuickExecBpu={vi.fn().mockResolvedValue(undefined)}
        toggleTlsInterceptMode={vi.fn().mockResolvedValue(undefined)}
        applyPreset={vi.fn()}
        toggleForceNoCache={vi.fn().mockResolvedValue(undefined)}
        resetAdvancedFilters={vi.fn()}
        toggleAllowRemote={vi.fn().mockResolvedValue(undefined)}
        toggleSystemProxy={vi.fn().mockResolvedValue(undefined)}
        generateStress10k={vi.fn().mockResolvedValue(undefined)}
        handleTogglePythonScript={vi.fn().mockResolvedValue(undefined)}
        setCertModalOpen={vi.fn()}
        handleChangeThrottleConfig={vi.fn().mockResolvedValue(undefined)}
        exportAllSessionsAs={vi.fn().mockResolvedValue(undefined)}
        exportSelectedSessionsAs={vi.fn().mockResolvedValue(undefined)}
        openSanitizedExportModal={vi.fn()}
        openOpenApiExportModal={vi.fn()}
        importArchiveDialog={vi.fn().mockResolvedValue(undefined)}
        saveToSqlite={vi.fn().mockResolvedValue(undefined)}
        loadFromSqlite={vi.fn().mockResolvedValue(undefined)}
        setConfirmSqlitePurgeOpen={vi.fn()}
        toggleDropNonMatching={vi.fn().mockResolvedValue(undefined)}
        setSessionRetentionLimit={vi.fn().mockResolvedValue(undefined)}
        handleOpenCustomRetentionLimit={vi.fn()}
        handleExportSettingsProfile={vi.fn().mockResolvedValue(undefined)}
        handleImportSettingsProfileDialog={vi.fn().mockResolvedValue(undefined)}
        onRequestResetAllSettings={onRequestResetAllSettings}
        showToast={vi.fn()}
      />
    );

      const resetBtn = await screen.findByText(/Reset All Settings to Defaults/i);
      fireEvent.click(resetBtn);

      expect(onRequestResetAllSettings).toHaveBeenCalledTimes(1);
      expect(confirmSpy).not.toHaveBeenCalled();
    } finally {
      cleanup();
      HTMLDialogElement.prototype.showModal = originalShowModal;
      HTMLDialogElement.prototype.close = originalClose;
    }
  });
});
