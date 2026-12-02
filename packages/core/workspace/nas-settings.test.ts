// @vitest-environment node
import { describe, expect, it } from "vitest";
import { deriveWorkspaceNasSettings } from "./nas-settings";

describe("deriveWorkspaceNasSettings", () => {
  it("disables NAS when there is no workspace", () => {
    expect(deriveWorkspaceNasSettings(null)).toEqual({ enabled: false });
    expect(deriveWorkspaceNasSettings(undefined)).toEqual({ enabled: false });
  });

  it("disables NAS when the setting is missing or false", () => {
    expect(deriveWorkspaceNasSettings({ settings: {} })).toEqual({
      enabled: false,
    });
    expect(deriveWorkspaceNasSettings({ settings: { nas_enabled: false } })).toEqual(
      { enabled: false },
    );
  });

  it("requires a strict boolean true", () => {
    // A legacy string or number must not silently enable NAS routing.
    expect(
      deriveWorkspaceNasSettings({ settings: { nas_enabled: "true" } }),
    ).toEqual({ enabled: false });
    expect(
      deriveWorkspaceNasSettings({ settings: { nas_enabled: 1 } }),
    ).toEqual({ enabled: false });
    expect(
      deriveWorkspaceNasSettings({ settings: { nas_enabled: true } }),
    ).toEqual({ enabled: true });
  });

  it("ignores unrelated settings", () => {
    expect(
      deriveWorkspaceNasSettings({
        settings: { nas_enabled: true, some_other_flag: false },
      }),
    ).toEqual({ enabled: true });
  });
});
