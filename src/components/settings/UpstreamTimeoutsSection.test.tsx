import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_UPSTREAM_TIMEOUT_CONFIG } from "../../types/proxy";
import { UpstreamTimeoutsSection } from "./UpstreamTimeoutsSection";

describe("UpstreamTimeoutsSection", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("renders current timeouts, validates bounds, saves changes, and warns on short TTFB", async () => {
    const onSetUpstreamTimeouts = vi.fn().mockResolvedValue(undefined);

    render(
      <UpstreamTimeoutsSection
        baseId="up-test"
        upstreamTimeouts={{ ...DEFAULT_UPSTREAM_TIMEOUT_CONFIG }}
        onSetUpstreamTimeouts={onSetUpstreamTimeouts}
      />
    );

    const connectInput = screen.getByLabelText(
      "Connect Timeout (s)"
    ) as HTMLInputElement;
    expect(connectInput.value).toBe("15");

    // Out-of-range value blocks submission and announces error
    fireEvent.change(connectInput, { target: { value: "0" } });
    fireEvent.click(
      screen.getByRole("button", {
        name: /Применить таймауты|Сохранить таймауты/i,
      })
    );
    expect(onSetUpstreamTimeouts).not.toHaveBeenCalled();

    // Valid values including short TTFB trigger warning banner + submit
    fireEvent.change(connectInput, { target: { value: "25" } });
    const ttfbInput = screen.getByLabelText(
      "Response Headers / TTFB (s)"
    ) as HTMLInputElement;
    fireEvent.change(ttfbInput, { target: { value: "10" } });

    expect(
      screen.getByText(/Короткий TTFB-таймаут \(< 30 s\)/i)
    ).toBeTruthy();

    fireEvent.click(
      screen.getByRole("button", {
        name: /Применить таймауты|Сохранить таймауты/i,
      })
    );

    await waitFor(() => {
      expect(onSetUpstreamTimeouts).toHaveBeenCalledWith({
        connectTimeoutSec: 25,
        responseHeaderTimeoutSec: 10,
        composerTimeoutSec: DEFAULT_UPSTREAM_TIMEOUT_CONFIG.composerTimeoutSec,
      });
    });
  });

  it("resets timeouts to factory defaults", async () => {
    const onSetUpstreamTimeouts = vi.fn().mockResolvedValue(undefined);

    render(
      <UpstreamTimeoutsSection
        baseId="up-reset"
        upstreamTimeouts={{
          connectTimeoutSec: 40,
          responseHeaderTimeoutSec: 60,
          composerTimeoutSec: 300,
        }}
        onSetUpstreamTimeouts={onSetUpstreamTimeouts}
      />
    );

    fireEvent.click(
      screen.getByRole("button", {
        name: /По умолчанию \(15s \/ Unlimited \/ 120s\)/i,
      })
    );

    await waitFor(() => {
      expect(onSetUpstreamTimeouts).toHaveBeenCalledWith({
        ...DEFAULT_UPSTREAM_TIMEOUT_CONFIG,
      });
    });
  });
});
