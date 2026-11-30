import { CrownIcon } from "lucide-react";

import { cn } from "~/lib/utils";
import type { BotAvatarColor } from "./types";

const AVATAR_COLOR_STYLES: Record<BotAvatarColor, { readonly box: string }> = {
  indigo: {
    box: "bg-indigo-50 text-indigo-700 border-indigo-200/80 dark:bg-indigo-950/60 dark:text-indigo-300 dark:border-indigo-800/70",
  },
  amber: {
    box: "bg-amber-50 text-amber-800 border-amber-200/80 dark:bg-amber-950/60 dark:text-amber-300 dark:border-amber-800/70",
  },
  rose: {
    box: "bg-rose-50 text-rose-700 border-rose-200/80 dark:bg-rose-950/60 dark:text-rose-300 dark:border-rose-800/70",
  },
  slate: {
    box: "bg-slate-100 text-slate-700 border-slate-300/80 dark:bg-slate-900 dark:text-slate-200 dark:border-slate-700",
  },
  emerald: {
    box: "bg-emerald-50 text-emerald-700 border-emerald-200/80 dark:bg-emerald-950/60 dark:text-emerald-300 dark:border-emerald-800/70",
  },
  violet: {
    box: "bg-violet-50 text-violet-700 border-violet-200/80 dark:bg-violet-950/60 dark:text-violet-300 dark:border-violet-800/70",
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
  lead = false,
  className,
}: {
  readonly color?: BotAvatarColor | undefined;
  readonly image?: string | undefined;
  readonly size?: "xs" | "sm" | "header" | "md" | "lg";
  readonly status?: "idle" | "working" | "paused";
  /** Marks the lead Bot. Decorative: name the role in text wherever the name is shown. */
  readonly lead?: boolean;
  readonly className?: string;
}) {
  const palette = AVATAR_COLOR_STYLES[color ?? "indigo"] ?? AVATAR_COLOR_STYLES.indigo;
  const sizeClass =
    size === "xs"
      ? "size-5.5 rounded-md"
      : size === "sm"
        ? "size-5 rounded"
        : size === "header"
          ? "size-7 rounded-lg"
          : size === "lg"
            ? "size-10 rounded-lg"
            : "size-8 rounded-md";
  const glyphClass =
    size === "xs"
      ? "size-3.5"
      : size === "sm"
        ? "size-3"
        : size === "header"
          ? "size-4"
          : size === "lg"
            ? "size-5"
            : "size-4";

  return (
    <span
      aria-hidden="true"
      className={cn(
        "relative inline-flex shrink-0 items-center justify-center border",
        sizeClass,
        palette.box,
        status === "paused" && "opacity-65",
        className,
      )}
    >
      {image ? (
        <img
          src={image}
          alt=""
          draggable={false}
          className="size-full rounded-[inherit] object-cover"
        />
      ) : (
        <svg
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.9"
          strokeLinecap="round"
          strokeLinejoin="round"
          className={glyphClass}
        >
          <rect x="4" y="6" width="16" height="12" rx="4" />
          <circle cx="9.5" cy="12" r="1.25" fill="currentColor" stroke="none" />
          <circle cx="14.5" cy="12" r="1.25" fill="currentColor" stroke="none" />
          <path d="M12 3v3" />
        </svg>
      )}
      {lead ? (
        <span
          className={cn(
            "absolute inline-flex items-center justify-center rounded-full bg-foreground text-background",
            size === "xs" || size === "sm"
              ? "-top-1 -right-1 size-3"
              : "-top-1.5 -right-1.5 size-4",
          )}
        >
          <CrownIcon className={size === "xs" || size === "sm" ? "size-2" : "size-2.5"} />
        </span>
      ) : null}
      {status === "working" ? (
        <span className="absolute -right-0.5 -bottom-0.5 size-2.5 rounded-full border-2 border-sidebar bg-info" />
      ) : null}
    </span>
  );
}
