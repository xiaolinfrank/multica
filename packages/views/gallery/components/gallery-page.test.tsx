import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { api } from "@multica/core/api";
import { I18nProvider } from "@multica/core/i18n/react";
import type { GalleryWork } from "@multica/core/types";
import enGallery from "../../locales/en/gallery.json";
import { GalleryPage } from "./gallery-page";

vi.mock("@multica/core/hooks", () => ({ useWorkspaceId: () => "ws-1" }));
vi.mock("@multica/core/api", () => ({
  api: { getGallery: vi.fn(), getBaseUrl: () => "" },
}));

const getGallery = vi.mocked(api.getGallery);
const overviewUrl = "/api/gallery/assets/acme/overview.html?exp=1796750000&sig=abc";
const adminUrl = "/api/gallery/assets/acme/admin.html?exp=1796750000&sig=def";
const diagramUrl = "/api/gallery/assets/acme/diagram.jpg?exp=1796750000&sig=ghi";
const work: GalleryWork = {
  id: "multi",
  name: "Multi-screen work",
  summary: "Fixture",
  tagline: "Multi tagline",
  highlights: ["Fixture highlight"],
  screens: [
    { id: "a", name: "Overview", summary: "Fixture A", asset_url: overviewUrl, credentials: { account: "alice", password: "pw-a" } },
    { id: "b", name: "Admin", summary: "Fixture B", asset_url: adminUrl, credentials: { account: "bob", password: "pw-b" } },
  ],
  diagrams: [{
    id: "d1",
    file: "diagram.jpg",
    asset_url: diagramUrl,
    title: "Plate one",
    short_title: "One",
    caption: "Cap one",
    description: "A longer description than the caption.",
  }],
};
const singleWork: GalleryWork = {
  id: "single",
  name: "Single-screen work",
  summary: "Fixture",
  tagline: "Single tagline",
  highlights: [],
  screens: [{ id: "s", name: "Screen S", summary: "Fixture S" }],
};

function renderPage() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <I18nProvider locale="en" resources={{ en: { gallery: enGallery } }}>
        <GalleryPage />
      </I18nProvider>
    </QueryClientProvider>,
  );
}

afterEach(() => {
  getGallery.mockReset();
  vi.restoreAllMocks();
});

describe("GalleryPage", () => {
  it("renders fetched works, diagrams, and live covers and opens the selected screen", async () => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 440, 275));
    getGallery.mockResolvedValue({ works: [singleWork, work] });
    renderPage();

    expect(screen.getByRole("heading", { name: enGallery.page.title })).toBeInTheDocument();
    expect(await screen.findByRole("img", { name: "Plate one" })).toHaveAttribute("src", diagramUrl);
    expect(getGallery).toHaveBeenCalledWith("ws-1");
    for (const entry of [work, singleWork]) {
      expect(screen.getByRole("heading", { name: entry.name })).toBeInTheDocument();
      expect(screen.getByText(entry.tagline)).toBeInTheDocument();
      for (const item of entry.screens) {
        expect(screen.getByRole("button", { name: item.name })).toBeInTheDocument();
      }
    }
    expect(screen.getByText("Fixture highlight")).toBeInTheDocument();
    expect(screen.getByTitle(`${work.name} · Overview`)).toHaveAttribute("src", overviewUrl);

    fireEvent.click(screen.getByRole("button", { name: "Admin" }));
    const dialog = within(screen.getByRole("dialog"));
    const frame = dialog.getByTitle(`${work.name} · Admin`);
    expect(frame).toHaveAttribute("src", adminUrl);
    expect(frame).toHaveAttribute("allow", "fullscreen");
    expect(frame.getAttribute("sandbox")).toContain("allow-same-origin");
    expect(frame.getAttribute("sandbox")).not.toContain("allow-top-navigation");
    expect(dialog.getByText("Signed in as bob / pw-b")).toBeInTheDocument();
    expect(dialog.getByRole("tab", { name: "Admin" })).toHaveAttribute("aria-selected", "true");

    fireEvent.click(dialog.getByRole("tab", { name: "Overview" }));
    expect(dialog.getByTitle(`${work.name} · Overview`)).toHaveAttribute("src", overviewUrl);
    expect(dialog.getByText("Signed in as alice / pw-a")).toBeInTheDocument();
    expect(dialog.queryByText("Signed in as bob / pw-b")).not.toBeInTheDocument();

    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.getByRole("heading", { name: enGallery.page.title })).toBeInTheDocument();
  });

  it("shows the empty state for an empty workspace catalog", async () => {
    getGallery.mockResolvedValue({ works: [] });
    renderPage();

    expect(await screen.findByText(enGallery.empty.title)).toBeInTheDocument();
    expect(screen.getByText(enGallery.empty.description)).toBeInTheDocument();
  });

  it("shows a load error and recovers when retried", async () => {
    getGallery.mockRejectedValueOnce(new Error("Network error")).mockResolvedValueOnce({ works: [work] });
    renderPage();

    expect(await screen.findByText(enGallery.error.title)).toBeInTheDocument();
    expect(screen.getByText(enGallery.error.description)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: enGallery.error.retry }));

    expect(await screen.findByRole("heading", { name: work.name })).toBeInTheDocument();
    expect(getGallery).toHaveBeenCalledTimes(2);
    expect(screen.queryByText(enGallery.error.title)).not.toBeInTheDocument();
  });

  it("keeps the skeleton visible while the first request is pending", async () => {
    getGallery.mockReturnValue(new Promise(() => {}));
    const { container } = renderPage();

    await waitFor(() => expect(getGallery).toHaveBeenCalledOnce());
    expect(container.querySelector('[aria-busy="true"] [data-slot="skeleton"]')).toBeInTheDocument();
    expect(screen.queryByText(enGallery.empty.title)).not.toBeInTheDocument();
  });
});