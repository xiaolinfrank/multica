"use client";

import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { galleryCatalogOptions } from "@multica/core/gallery";
import { useWorkspaceId } from "@multica/core/hooks";
import { Button } from "@multica/ui/components/ui/button";
import { Skeleton } from "@multica/ui/components/ui/skeleton";
import { AlertCircle, Image as Images, Play } from "@multica/ui/icons";
import { cn } from "@multica/ui/lib/utils";
import { CollectionPageHeader, CollectionPageState } from "../../layout";
import { PAGE_GUTTER } from "../../layout/page-header";
import { useT } from "../../i18n";
import type { GalleryWork } from "./gallery-catalog";
import { GalleryHeroCarousel } from "./gallery-hero-carousel";
import { PrototypeThumbnail } from "./prototype-frame";
import { PrototypeViewer } from "./prototype-viewer";

interface OpenTarget {
  workId: string;
  screenId: string;
}

export function GalleryPage() {
  const wsId = useWorkspaceId();
  return <WorkspaceGallery key={wsId} wsId={wsId} />;
}

function WorkspaceGallery({ wsId }: { wsId: string }) {
  const { t } = useT("gallery");
  const [target, setTarget] = useState<OpenTarget | null>(null);
  const { data, isPending, isError, isFetching, refetch } = useQuery(galleryCatalogOptions(wsId));
  const works = data?.works ?? [];
  const plated = works.find((work) => (work.diagrams?.length ?? 0) > 0);
  const activeWork = works.find((work) => work.id === target?.workId);

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      <CollectionPageHeader icon={Images} title={t(($) => $.page.title)} />

      <div
        className={cn("flex min-h-0 flex-1 flex-col overflow-y-auto py-4", PAGE_GUTTER)}
        aria-busy={isFetching && !data}
      >
        {isPending && !data ? (
          <div className="flex flex-col gap-4" aria-hidden="true">
            <Skeleton className="aspect-video max-h-[62svh] w-full rounded-xl" />
            <Skeleton className="h-48 w-full rounded-xl" />
          </div>
        ) : isError && !data ? (
          <CollectionPageState
            icon={AlertCircle}
            title={t(($) => $.error.title)}
            description={t(($) => $.error.description)}
            actions={
              <Button variant="outline" onClick={() => void refetch()} disabled={isFetching}>
                {t(($) => $.error.retry)}
              </Button>
            }
          />
        ) : works.length === 0 ? (
          <CollectionPageState
            icon={Images}
            title={t(($) => $.empty.title)}
            description={t(($) => $.empty.description)}
          />
        ) : (
          <div className="flex flex-col gap-4">
            {plated ? <GalleryHeroCarousel key={plated.id} work={plated} /> : null}
            {works.map((work) => (
              <WorkCard
                key={work.id}
                work={work}
                onOpen={(screenId) => setTarget({ workId: work.id, screenId })}
              />
            ))}
          </div>
        )}
      </div>

      <PrototypeViewer
        work={activeWork ?? null}
        initialScreenId={target?.screenId}
        onClose={() => setTarget(null)}
      />
    </div>
  );
}

interface WorkCardProps {
  work: GalleryWork;
  onOpen: (screenId: string) => void;
}

/**
 * One delivered work: a live miniature of its lead screen beside the pitch and
 * a row of entry points, one per screen.
 *
 * Laid out as a wide row rather than a grid tile so a gallery holding a single
 * work still reads as deliberate, and a gallery holding ten reads as a list of
 * substantial things rather than a wall of thumbnails.
 */
function WorkCard({ work, onOpen }: WorkCardProps) {
  const { t } = useT("gallery");
  const lead = work.screens[0];

  return (
    <article className="overflow-hidden rounded-xl border bg-card">
      <div className="grid md:grid-cols-[minmax(0,440px)_minmax(0,1fr)]">
        {lead ? (
          <button
            type="button"
            onClick={() => onOpen(lead.id)}
            aria-label={t(($) => $.work.open_screen, { screen: lead.name })}
            className="group relative aspect-[16/10] border-b bg-surface text-left md:border-r md:border-b-0"
          >
            <PrototypeThumbnail
              screen={lead}
              title={`${work.name} · ${lead.name}`}
              className="h-full w-full"
            />
            <span className="absolute inset-0 flex items-center justify-center bg-background/60 opacity-0 backdrop-blur-[1px] transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100">
              <span className="inline-flex items-center gap-1.5 rounded-md bg-foreground px-3 py-1.5 text-caption font-medium text-background">
                <Play aria-hidden="true" className="size-3.5" />
                {t(($) => $.work.open)}
              </span>
            </span>
          </button>
        ) : null}

        <div className="flex min-w-0 flex-col gap-3 p-5">
          <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
            <h2 className="text-title-sm font-semibold text-foreground">{work.name}</h2>
            <span className="text-caption text-muted-foreground">{work.tagline}</span>
          </div>

          <p className="text-body text-muted-foreground">{work.summary}</p>

          {work.highlights.length > 0 ? (
            <ul className="flex flex-wrap gap-1.5">
              {work.highlights.map((highlight) => (
                <li
                  key={highlight}
                  className="rounded-md bg-accent/50 px-2 py-0.5 text-caption text-muted-foreground"
                >
                  {highlight}
                </li>
              ))}
            </ul>
          ) : null}

          <div className="mt-auto pt-1">
            <div className="flex flex-wrap items-center gap-2">
              {work.screens.map((screen, index) => (
                <Button
                  key={screen.id}
                  type="button"
                  size="sm"
                  variant={index === 0 ? "default" : "outline"}
                  className="h-8"
                  onClick={() => onOpen(screen.id)}
                >
                  {screen.name}
                </Button>
              ))}
            </div>
          </div>
        </div>
      </div>
    </article>
  );
}
