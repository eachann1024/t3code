import {
  FORK_APP_NAME,
  FORK_APP_SHORT_NAME,
  FORK_APP_SUFFIX_NAME,
} from "@t3tools/shared/forkBrand";

import { cn } from "~/lib/utils";

export function ForkBrandWordmark({
  size = "sm",
  tone = "default",
  decorative = false,
  className,
}: {
  readonly size?: "sm" | "lg";
  readonly tone?: "default" | "backdrop";
  readonly decorative?: boolean;
  readonly className?: string;
}) {
  const isBackdrop = tone === "backdrop";
  const isLarge = size === "lg";
  return (
    <span
      {...(decorative ? {} : { role: "img", "aria-label": FORK_APP_NAME })}
      className={cn(
        "inline-flex min-w-0 items-baseline tracking-tight",
        isLarge ? "gap-1.5 text-lg" : "gap-1 text-sm font-semibold",
        className,
      )}
    >
      <span className={cn("truncate font-semibold", isBackdrop ? "text-white" : "text-foreground")}>
        {FORK_APP_SHORT_NAME}
      </span>
      <span
        className={cn(
          "truncate font-medium",
          !isLarge &&
            "[text-box:trim-both_cap_alphabetic] supports-[text-box:trim-both_cap_alphabetic]:py-1",
          isBackdrop ? "text-white/70" : "text-muted-foreground",
        )}
      >
        {FORK_APP_SUFFIX_NAME}
      </span>
    </span>
  );
}
