import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  OPEN_IN_APP_PREFERENCE_KEY,
  OPEN_IN_APP_SESSION_DISMISSED_KEY,
  readOpenInAppPreference,
  writeOpenInAppPreference,
} from "@/platform/open-in-app";
import { OpenInAppPrompt } from "./open-in-app-prompt";

function setBrowserUrl(path: string): void {
  window.history.replaceState({}, "", path);
}

beforeEach(() => {
  window.localStorage.clear();
  window.sessionStorage.clear();
  delete (window as unknown as Record<string, unknown>).desktopAPI;
  setBrowserUrl("/team/issues/MUL-42#comment-1");
});

afterEach(() => {
  window.localStorage.clear();
  window.sessionStorage.clear();
  delete (window as unknown as Record<string, unknown>).desktopAPI;
  setBrowserUrl("/");
});

describe("OpenInAppPrompt", () => {
  it("prompts on first browser visit and saves auto-open when checkbox is checked", async () => {
    const user = userEvent.setup();
    let capturedHandlers: { onOpened: () => void; onTimeout: () => void } | null = null;
    const launchHandoff = vi.fn((_url, handlers) => {
      capturedHandlers = handlers;
      return () => undefined;
    });

    render(<OpenInAppPrompt locale="zh-Hans" launchHandoff={launchHandoff} />);

    expect(await screen.findByText("在 BayClaw 客户端中打开？")).toBeInTheDocument();
    expect(screen.getByText("/team/issues/MUL-42#comment-1")).toBeInTheDocument();

    const checkbox = screen.getByRole("checkbox");
    await user.click(checkbox);
    await user.click(screen.getByRole("button", { name: "在客户端中打开" }));

    expect(readOpenInAppPreference()).toBe("always");
    expect(launchHandoff).toHaveBeenCalledWith(
      `bayclaw-open://navigate?path=${encodeURIComponent("/team/issues/MUL-42#comment-1")}`,
      expect.any(Object),
    );

    act(() => capturedHandlers?.onOpened());
    expect(await screen.findByText("已在 BayClaw 客户端中打开")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "取消自动打开" })).toBeInTheDocument();
  });

  it("opens once without persisting auto-open when checkbox is left unchecked", async () => {
    const user = userEvent.setup();
    const launchHandoff = vi.fn(() => () => undefined);

    render(<OpenInAppPrompt locale="zh-Hans" launchHandoff={launchHandoff} />);
    expect(await screen.findByText("在 BayClaw 客户端中打开？")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "在客户端中打开" }));

    expect(readOpenInAppPreference()).toBe("ask");
    expect(launchHandoff).toHaveBeenCalledTimes(1);
  });

  it("dismisses for the session when clicking stay in browser, and persists browser mode on don't ask again", async () => {
    const user = userEvent.setup();
    const launchHandoff = vi.fn(() => () => undefined);

    const { unmount } = render(
      <OpenInAppPrompt locale="zh-Hans" launchHandoff={launchHandoff} />,
    );
    expect(await screen.findByText("在 BayClaw 客户端中打开？")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "留在浏览器" }));

    expect(window.sessionStorage.getItem(OPEN_IN_APP_SESSION_DISMISSED_KEY)).toBe("1");
    expect(readOpenInAppPreference()).toBe("ask");
    expect(launchHandoff).not.toHaveBeenCalled();
    unmount();

    // Fresh tab session: choose "Don't ask again"
    window.sessionStorage.clear();
    render(<OpenInAppPrompt locale="zh-Hans" launchHandoff={launchHandoff} />);
    expect(await screen.findByText("在 BayClaw 客户端中打开？")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "不再提示" }));

    expect(window.localStorage.getItem(OPEN_IN_APP_PREFERENCE_KEY)).toBe("browser");
    expect(readOpenInAppPreference()).toBe("browser");
  });

  it("automatically triggers app handoff when auto-open is enabled, and allows turning it off", async () => {
    const user = userEvent.setup();
    writeOpenInAppPreference("always");
    let capturedHandlers: { onOpened: () => void; onTimeout: () => void } | null = null;
    const launchHandoff = vi.fn((_url, handlers) => {
      capturedHandlers = handlers;
      return () => undefined;
    });

    render(<OpenInAppPrompt locale="zh-Hans" launchHandoff={launchHandoff} />);

    expect(launchHandoff).toHaveBeenCalledTimes(1);
    expect(screen.queryByText("在 BayClaw 客户端中打开？")).not.toBeInTheDocument();

    act(() => capturedHandlers?.onTimeout());
    expect(await screen.findByText("未检测到 BayClaw 客户端")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "下载客户端" })).toHaveAttribute(
      "href",
      "/downloads/shell/",
    );

    await user.click(screen.getByRole("button", { name: "取消自动打开" }));
    expect(readOpenInAppPreference()).toBe("ask");
    expect(screen.queryByText("未检测到 BayClaw 客户端")).not.toBeInTheDocument();
  });

  it("is a complete no-op inside the BayClaw desktop shell", () => {
    Object.defineProperty(window, "desktopAPI", {
      configurable: true,
      value: { shellKind: "thin" },
    });
    const launchHandoff = vi.fn(() => () => undefined);

    render(<OpenInAppPrompt locale="zh-Hans" launchHandoff={launchHandoff} />);
    expect(screen.queryByText("在 BayClaw 客户端中打开？")).not.toBeInTheDocument();
    expect(launchHandoff).not.toHaveBeenCalled();
  });
});
