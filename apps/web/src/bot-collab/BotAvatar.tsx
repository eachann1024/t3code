import { cn } from "~/lib/utils";
import type { BotAvatarColor } from "./types";

const AVATAR_COLOR_STYLES: Record<
  BotAvatarColor,
  { readonly box: string; readonly dot: string; readonly ring: string }
> = {
  indigo: {
    box: "bg-indigo-500/14 text-indigo-600 dark:bg-indigo-400/18 dark:text-indigo-300",
    dot: "bg-indigo-500 dark:bg-indigo-400",
    ring: "ring-indigo-500/55 dark:ring-indigo-400/60",
  },
  amber: {
    box: "bg-amber-500/14 text-amber-700 dark:bg-amber-400/18 dark:text-amber-300",
    dot: "bg-amber-500 dark:bg-amber-400",
    ring: "ring-amber-600/55 dark:ring-amber-400/60",
  },
  rose: {
    box: "bg-rose-500/14 text-rose-600 dark:bg-rose-400/18 dark:text-rose-300",
    dot: "bg-rose-500 dark:bg-rose-400",
    ring: "ring-rose-500/55 dark:ring-rose-400/60",
  },
  slate: {
    box: "bg-slate-500/14 text-slate-600 dark:bg-slate-400/18 dark:text-slate-300",
    dot: "bg-slate-500 dark:bg-slate-400",
    ring: "ring-slate-500/55 dark:ring-slate-300/60",
  },
  emerald: {
    box: "bg-emerald-500/14 text-emerald-700 dark:bg-emerald-400/18 dark:text-emerald-300",
    dot: "bg-emerald-500 dark:bg-emerald-400",
    ring: "ring-emerald-600/55 dark:ring-emerald-400/60",
  },
  violet: {
    box: "bg-violet-500/14 text-violet-700 dark:bg-violet-400/18 dark:text-violet-300",
    dot: "bg-violet-500 dark:bg-violet-400",
    ring: "ring-violet-500/55 dark:ring-violet-400/60",
  },
};

export const BOT_AVATAR_COLORS: ReadonlyArray<BotAvatarColor> = [
  "indigo",
  "amber",
  "rose",
  "slate",
  "emerald",
  "violet",
];

export function botAvatarSwatchDotClass(color: BotAvatarColor): string {
  return AVATAR_COLOR_STYLES[color].dot;
}

const AVATAR_IMAGE_SIZE = 128;

/** Crops to a centered square and shrinks it so the picture stays a few KB in every snapshot. */
export async function shrinkAvatarImage(file: File): Promise<string> {
  const bitmap = await createImageBitmap(file);
  const side = Math.min(bitmap.width, bitmap.height);
  const canvas = document.createElement("canvas");
  canvas.width = AVATAR_IMAGE_SIZE;
  canvas.height = AVATAR_IMAGE_SIZE;
  const context = canvas.getContext("2d");
  if (!context) {
    bitmap.close();
    throw new Error("Canvas unavailable");
  }
  context.imageSmoothingQuality = "high";
  context.drawImage(
    bitmap,
    (bitmap.width - side) / 2,
    (bitmap.height - side) / 2,
    side,
    side,
    0,
    0,
    AVATAR_IMAGE_SIZE,
    AVATAR_IMAGE_SIZE,
  );
  const webp = canvas.toDataURL("image/webp", 0.85);
  const encoded = webp.startsWith("data:image/webp") ? webp : canvas.toDataURL("image/png");
  bitmap.close();
  return encoded;
}

export function BotAvatar({
  color,
  image,
  size = "md",
  status = "idle",
  lead: _lead = false,
  className,
}: {
  readonly color?: BotAvatarColor | undefined;
  readonly image?: string | undefined;
  readonly size?: "xs" | "sm" | "header" | "md" | "lg" | "xl";
  readonly status?: "idle" | "working" | "paused";
  /** Retained for caller compatibility; lead role renders inline beside the Bot name. */
  readonly lead?: boolean;
  readonly className?: string;
}) {
  const palette = AVATAR_COLOR_STYLES[color ?? "indigo"] ?? AVATAR_COLOR_STYLES.indigo;
  const sizeClass =
    size === "xs"
      ? "size-5.5"
      : size === "sm"
        ? "size-5"
        : size === "header"
          ? "size-7"
          : size === "lg"
            ? "size-10"
            : size === "xl"
              ? "size-14"
              : "size-7";
  const glyphClass =
    size === "xs"
      ? "size-3"
      : size === "sm"
        ? "size-3"
        : size === "header"
          ? "size-4"
          : size === "lg"
            ? "size-5"
            : size === "xl"
              ? "size-7"
              : "size-4";

  return (
    <span
      aria-hidden="true"
      className={cn(
        "relative inline-flex shrink-0 items-center justify-center rounded-full",
        sizeClass,
        image ? [size === "lg" || size === "xl" ? "ring-2" : "ring-1", palette.ring] : palette.box,
        status === "paused" && "opacity-60",
        className,
      )}
    >
      {image ? (
        <img src={image} alt="" draggable={false} className="size-full rounded-full object-cover" />
      ) : (
        <svg
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.75"
          strokeLinecap="round"
          strokeLinejoin="round"
          className={glyphClass}
        >
          <rect x="4" y="6" width="16" height="12" rx="4" />
          <circle cx="9.5" cy="12" r="1.2" fill="currentColor" stroke="none" />
          <circle cx="14.5" cy="12" r="1.2" fill="currentColor" stroke="none" />
          <path d="M12 3v3" />
        </svg>
      )}
      {status === "working" ? (
        <span className="absolute -right-0.5 -bottom-0.5 size-2.5 rounded-full bg-info ring-2 ring-background" />
      ) : null}
    </span>
  );
}
