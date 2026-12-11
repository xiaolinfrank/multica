// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
  buildContextMenuEntries,
  executeContextMenuAction,
  type ContextMenuActionHost,
  type ContextMenuAction,
  type ContextMenuContext,
  type ContextMenuEntry,
  type ContextMenuInput,
} from "./context-menu";

const serverUrl = "https://bayclaw.example.com";
const currentUrl = "https://bayclaw.example.com/issues/MUL-1";

function makeInput(overrides: Partial<ContextMenuInput> = {}): ContextMenuInput {
  return {
    x: 12,
    y: 34,
    isEditable: false,
    selectionText: "",
    linkURL: "",
    mediaType: "none",
    hasImageContents: false,
    misspelledWord: "",
    dictionarySuggestions: [],
    editFlags: {
      canUndo: false,
      canRedo: false,
      canCut: false,
      canCopy: false,
      canPaste: false,
      canSelectAll: false,
    },
    ...overrides,
  };
}

function makeContext(overrides: Partial<ContextMenuContext> = {}): ContextMenuContext {
  return {
    currentUrl,
    serverUrl,
    canGoBack: false,
    canGoForward: false,
    includeInspect: false,
    ...overrides,
  };
}

function items(entries: readonly ContextMenuEntry[]) {
  return entries.filter(
    (entry): entry is Extract<ContextMenuEntry, { type: "item" }> => entry.type === "item",
  );
}

function labels(entries: readonly ContextMenuEntry[]): string[] {
  return items(entries).map((entry) => entry.label);
}

function labelFor(entries: readonly ContextMenuEntry[], label: string) {
  const item = items(entries).find((entry) => entry.label === label);
  if (!item) throw new Error(`missing menu item: ${label}`);
  return item;
}

function expectWellFormed(entries: readonly ContextMenuEntry[]): void {
  expect(entries.length).toBeGreaterThan(0);
  expect(entries[0]?.type).toBe("item");
  expect(entries[entries.length - 1]?.type).toBe("item");
  for (let index = 1; index < entries.length; index += 1) {
    expect(entries[index]?.type === "separator" && entries[index - 1]?.type === "separator").toBe(
      false,
    );
  }
}

describe("buildContextMenuEntries", () => {
  it("keeps Reload and allowed Inspect on floating chat canvas without Back or Forward", () => {
    const entries = buildContextMenuEntries(makeInput(), makeContext({
      serverUrl: null,
      includeNavigation: false,
      includeInspect: true,
    }));
    expect(labels(entries)).toEqual(["Reload", "Inspect Element"]);
    expectWellFormed(entries);
  });

  it("builds a spelling and editing menu for a misspelled editable field", () => {
    const entries = buildContextMenuEntries(
      makeInput({
        isEditable: true,
        misspelledWord: "teh",
        dictionarySuggestions: ["the", "ten", "tea", "tech", "tenth", "extra", "seventh"],
        editFlags: {
          canUndo: true,
          canRedo: false,
          canCut: false,
          canCopy: false,
          canPaste: true,
          canSelectAll: true,
        },
      }),
      makeContext(),
    );

    const menuLabels = labels(entries);
    expect(menuLabels.slice(0, 5)).toEqual(["the", "ten", "tea", "tech", "tenth"]);
    expect(menuLabels[5]).toBe("Add to Dictionary");
    expect(menuLabels).toEqual(
      expect.arrayContaining(["Undo", "Redo", "Cut", "Copy", "Paste", "Select All"]),
    );
    expect(menuLabels).not.toContain("Back");
    expect(menuLabels).not.toContain("Reload");

    expect(labelFor(entries, "Undo").enabled).toBe(true);
    expect(labelFor(entries, "Redo").enabled).toBe(false);
    expect(labelFor(entries, "Copy").enabled).toBe(false);
    expect(labelFor(entries, "Select All").enabled).toBe(true);
    expectWellFormed(entries);
  });

  it("offers Copy plus Inspect for a non-editable selection", () => {
    const entries = buildContextMenuEntries(
      makeInput({
        selectionText: "selected text",
        editFlags: { ...makeInput().editFlags, canCopy: true },
      }),
      makeContext({ includeInspect: true }),
    );

    expect(labels(entries)).toEqual(["Copy", "Inspect Element"]);
    expect(labelFor(entries, "Copy").enabled).toBe(true);
    expectWellFormed(entries);
  });

  it("omits Open Link in New Window for same-origin links when supportsNewWindow is false", () => {
    const entries = buildContextMenuEntries(
      makeInput({ linkURL: "https://bayclaw.example.com/issues/MUL-2" }),
      makeContext({ supportsNewWindow: false }),
    );

    expect(labels(entries)).toEqual([
      "Open Link in Browser",
      "Copy Link Address",
    ]);
    expectWellFormed(entries);
  });

  it("includes new-window, browser, and copy actions for a same-origin link", () => {
    const entries = buildContextMenuEntries(
      makeInput({ linkURL: "https://bayclaw.example.com/issues/MUL-2" }),
      makeContext(),
    );

    expect(labels(entries)).toEqual([
      "Open Link in New Window",
      "Open Link in Browser",
      "Copy Link Address",
    ]);
    expectWellFormed(entries);
  });

  it("places Open Link in New Tab before Open Link in New Window when supportsTabs is true", () => {
    const entries = buildContextMenuEntries(
      makeInput({ linkURL: "https://bayclaw.example.com/issues/MUL-2" }),
      makeContext({ supportsTabs: true }),
    );

    expect(labels(entries)).toEqual([
      "Open Link in New Tab",
      "Open Link in New Window",
      "Open Link in Browser",
      "Copy Link Address",
    ]);
    expect(labelFor(entries, "Open Link in New Tab").action).toEqual({
      type: "openLinkNewTab",
      url: "https://bayclaw.example.com/issues/MUL-2",
    });
    expectWellFormed(entries);

    const externalEntries = buildContextMenuEntries(
      makeInput({ linkURL: "https://external.example.com/doc" }),
      makeContext({ supportsTabs: true }),
    );
    expect(labels(externalEntries)).toEqual([
      "Open Link in Browser",
      "Copy Link Address",
    ]);
  });

  it("omits the new-window action for an external link", () => {
    const entries = buildContextMenuEntries(
      makeInput({ linkURL: "https://example.org/docs" }),
      makeContext(),
    );

    expect(labels(entries)).toEqual(["Open Link in Browser", "Copy Link Address"]);
  });

  it("ignores unsafe links", () => {
    for (const linkURL of [
      "javascript:alert(1)",
      "file:///etc/passwd",
      "smb://10.0.0.1/share/a",
      "bayclaw-open://open?path=%2FVolumes%2FShare",
    ]) {
      const entries = buildContextMenuEntries(makeInput({ linkURL }), makeContext());
      const menuLabels = labels(entries);
      expect(menuLabels).not.toContain("Open Link in Browser");
      expect(menuLabels).not.toContain("Open Link in New Window");
      expect(menuLabels).not.toContain("Copy Link Address");
      expect(menuLabels).toEqual(["Back", "Forward", "Reload", "Copy Current URL", "Open Current Page in Browser"]);
    }
  });

  it("offers Copy Image only when the image has pixels", () => {
    const withPixels = buildContextMenuEntries(
      makeInput({ mediaType: "image", hasImageContents: true }),
      makeContext(),
    );
    expect(labels(withPixels)).toEqual(["Copy Image"]);
    expect(withPixels[0]).toEqual({
      type: "item",
      label: "Copy Image",
      enabled: true,
      action: { type: "copyImage", x: 12, y: 34 },
    });

    const withoutPixels = buildContextMenuEntries(
      makeInput({ mediaType: "image", hasImageContents: false }),
      makeContext(),
    );
    expect(labels(withoutPixels)).not.toContain("Copy Image");
  });

  it("offers navigation and page actions on empty canvas of a trusted origin", () => {
    const entries = buildContextMenuEntries(
      makeInput(),
      makeContext({ canGoBack: true, canGoForward: false }),
    );

    expect(labels(entries)).toEqual([
      "Back",
      "Forward",
      "Reload",
      "Copy Current URL",
      "Open Current Page in Browser",
    ]);
    expect(labelFor(entries, "Back").enabled).toBe(true);
    expect(labelFor(entries, "Forward").enabled).toBe(false);
    expect(labelFor(entries, "Reload").enabled).toBe(true);
    expectWellFormed(entries);
  });

  it("omits page URL actions on an untrusted or blank URL", () => {
    for (const url of ["about:blank", "", "file:///tmp/setup.html", "https://evil.example.com/"]) {
      const entries = buildContextMenuEntries(makeInput(), makeContext({ currentUrl: url }));
      expect(labels(entries)).toEqual(["Back", "Forward", "Reload"]);
    }
  });

  it("omits page URL actions when no server is configured", () => {
    const entries = buildContextMenuEntries(
      makeInput(),
      makeContext({ serverUrl: null }),
    );
    expect(labels(entries)).toEqual(["Back", "Forward", "Reload"]);
  });

  it("appends an inspect entry when enabled", () => {
    const entries = buildContextMenuEntries(
      makeInput(),
      makeContext({ includeInspect: true }),
    );
    expect(entries[entries.length - 1]).toEqual({
      type: "item",
      label: "Inspect Element",
      enabled: true,
      action: { type: "inspect", x: 12, y: 34 },
    });
    expect(entries[entries.length - 2]?.type).toBe("separator");
    expectWellFormed(entries);
  });
});

describe("executeContextMenuAction", () => {
  function createHost() {
    const calls: string[] = [];
    const host: ContextMenuActionHost = {
      openExternal: (url) => calls.push(`openExternal:${url}`),
      copyText: (text) => calls.push(`copyText:${text}`),
      copyImageAt: (x, y) => calls.push(`copyImageAt:${x},${y}`),
      inspectElement: (x, y) => calls.push(`inspectElement:${x},${y}`),
      openNewTab: (url) => calls.push(`openNewTab:${url}`),
      openWindow: (url) => calls.push(`openWindow:${url}`),
      goBack: () => calls.push("back"),
      goForward: () => calls.push("forward"),
      reload: () => calls.push("reload"),
      edit: (action, value) => calls.push(`edit:${action}:${value}`),
    };
    return { host, calls };
  }

  it("routes every action to the matching host method", () => {
    const cases: Array<[ContextMenuAction, string]> = [
      [{ type: "undo" }, "edit:undo:"],
      [{ type: "redo" }, "edit:redo:"],
      [{ type: "cut" }, "edit:cut:"],
      [{ type: "copy" }, "edit:copy:"],
      [{ type: "paste" }, "edit:paste:"],
      [{ type: "selectAll" }, "edit:selectAll:"],
      [{ type: "replaceMisspelling", suggestion: "the" }, "edit:replaceMisspelling:the"],
      [{ type: "addToDictionary", word: "bayclaw" }, "edit:addToDictionary:bayclaw"],
      [{ type: "openLinkNewTab", url: "https://x.test/tab" }, "openNewTab:https://x.test/tab"],
      [{ type: "openLinkNewWindow", url: "https://x.test/a" }, "openWindow:https://x.test/a"],
      [{ type: "openLinkExternal", url: "https://x.test/a" }, "openExternal:https://x.test/a"],
      [{ type: "openPageExternal", url: "https://x.test/b" }, "openExternal:https://x.test/b"],
      [{ type: "copyLink", url: "https://x.test/a" }, "copyText:https://x.test/a"],
      [{ type: "copyPageUrl", url: "https://x.test/b" }, "copyText:https://x.test/b"],
      [{ type: "copyImage", x: 3, y: 4 }, "copyImageAt:3,4"],
      [{ type: "back" }, "back"],
      [{ type: "forward" }, "forward"],
      [{ type: "reload" }, "reload"],
      [{ type: "inspect", x: 5, y: 6 }, "inspectElement:5,6"],
    ];

    for (const [action, expected] of cases) {
      const { host, calls } = createHost();
      executeContextMenuAction(action, host);
      expect(calls).toEqual([expected]);
    }
  });
});
