import { useEffect, useState } from "react";
import { CalendarDays } from "lucide-react";
import { cn } from "@components/lib/utils";
import { hasEventPoster } from "@lib/eventPoster";

function formatPosterDate(startDate?: string | null): string {
  if (!startDate) return "Date to be announced";
  const date = new Date(startDate);
  if (Number.isNaN(date.getTime())) return "Date to be announced";
  return new Intl.DateTimeFormat("en-US", {
    weekday: "long",
    month: "long",
    day: "numeric",
    year: "numeric",
    timeZone: "America/Los_Angeles",
  }).format(date);
}

export default function EventPoster({
  src,
  title,
  startDate,
  className,
  imageClassName,
}: {
  src?: string | null;
  title?: string | null;
  startDate?: string | null;
  className?: string;
  imageClassName?: string;
}) {
  const [loadState, setLoadState] = useState<{
    src: string;
    status: "loaded" | "error";
  } | null>(null);
  const name = String(title ?? "").trim() || "Untitled event";

  useEffect(() => {
    if (!hasEventPoster(src)) {
      setLoadState(null);
      return;
    }

    let cancelled = false;
    const image = new Image();
    setLoadState(null);
    image.onload = () => {
      if (!cancelled) setLoadState({ src, status: "loaded" });
    };
    image.onerror = () => {
      if (!cancelled) setLoadState({ src, status: "error" });
    };
    image.src = src;

    return () => {
      cancelled = true;
      image.onload = null;
      image.onerror = null;
    };
  }, [src]);

  const status = loadState && loadState.src === src ? loadState.status : "loading";

  if (hasEventPoster(src) && status !== "error") {
    const loaded = status === "loaded";
    return (
      <span
        aria-busy={!loaded}
        data-poster-state={loaded ? "loaded" : "loading"}
        className={cn(
          "relative block aspect-video h-full w-full overflow-hidden",
          className,
        )}
      >
        {loaded ? (
          <img
            src={src}
            alt=""
            onError={() => setLoadState({ src, status: "error" })}
            className={cn("block h-full w-full object-cover", imageClassName)}
          />
        ) : (
          <span
            aria-hidden="true"
            className="absolute inset-0 animate-pulse bg-brand-100"
          />
        )}
      </span>
    );
  }

  const titleSize =
    name.length > 110
      ? "clamp(0.85rem, 4.5cqw, 2.5rem)"
      : name.length > 65
        ? "clamp(1rem, 5.5cqw, 3rem)"
        : name.length > 35
          ? "clamp(1.1rem, 6.8cqw, 3.75rem)"
          : "clamp(1.25rem, 8.5cqw, 4.75rem)";

  return (
    <span
      data-fallback-poster=""
      className={cn(
        "relative isolate flex aspect-video h-full w-full overflow-hidden bg-navy-900 text-left text-white",
        className,
      )}
      style={{ containerType: "inline-size" }}
    >
      <span aria-hidden="true" className="pointer-events-none absolute inset-0 -z-10">
        <span className="absolute -right-[12%] -top-[35%] aspect-square w-[55%] rounded-full border border-white/10" />
        <span className="absolute -right-[3%] -top-[18%] aspect-square w-[37%] rounded-full border border-white/10" />
        <span className="absolute bottom-[12%] right-[8%] h-[7cqw] w-[7cqw] rotate-12 rounded-[1cqw] border border-lightBlue/30" />
      </span>
      <span
        className="flex h-full w-full min-w-0 flex-col justify-center"
        style={{ padding: "clamp(0.85rem, 6cqw, 3.5rem)", paddingTop: "clamp(2rem, 7cqw, 3.5rem)", gap: "clamp(0.5rem, 2.2cqw, 1.25rem)" }}
      >
        <span aria-hidden="true" className="block h-1 w-[10cqw] max-w-16 rounded-full bg-lightBlue" />
        <span
          className="block min-w-0 whitespace-normal font-extrabold leading-[1.05] tracking-tight text-white"
          style={{ fontSize: titleSize, overflowWrap: "anywhere", textWrap: "balance" }}
        >
          {name}
        </span>
        <span
          className="flex min-w-0 items-center gap-[1.5cqw] font-semibold uppercase tracking-[0.12em] text-lightBlue"
          style={{ fontSize: "clamp(0.65rem, 2.8cqw, 1.1rem)", lineHeight: 1.4 }}
        >
          <CalendarDays aria-hidden="true" className="h-[1.2em] w-[1.2em] shrink-0" />
          <span className="min-w-0 whitespace-normal" style={{ overflowWrap: "anywhere" }}>
            {formatPosterDate(startDate)}
          </span>
        </span>
      </span>
    </span>
  );
}
