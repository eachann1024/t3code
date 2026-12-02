import type { ReactNode } from "react";
import type { LucideIcon } from "lucide-react";

import { cn } from "~/lib/utils";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";

export function TimelineSystemDivider(props: {
  readonly label: string;
  readonly detail?: ReactNode | null;
  readonly tone?: "neutral" | "danger";
  readonly icon?: LucideIcon;
  readonly showDetailSeparator?: boolean;
  readonly wrapDetail?: boolean;
  readonly actionLabel?: string;
  readonly onAction?: () => void;
  readonly className?: string;
}) {
  const Icon = props.icon;
  const isDanger = props.tone === "danger";
  const content = (
    <>
      <span
        className={cn(
          "inline-flex items-center gap-1.5 font-medium",
          props.wrapDetail && "shrink-0 whitespace-nowrap",
        )}
      >
        {Icon ? <Icon className="size-3 shrink-0" /> : null}
        {props.label}
      </span>
      {props.detail ? (
        <span
          className={cn(
            "min-w-0",
            props.wrapDetail ? "ml-1.5 wrap-anywhere" : "inline-flex items-center",
            typeof props.detail === "string" &&
              (props.wrapDetail ? "whitespace-pre-wrap" : "max-w-80 truncate"),
          )}
        >
          {props.showDetailSeparator === false ? null : (
            <span aria-hidden="true" className="text-muted-foreground/45">
              ·{"\u00a0"}
            </span>
          )}
          {props.detail}
        </span>
      ) : null}
    </>
  );

  const pillClassName = cn(
    "inline-flex min-w-0 items-center justify-center gap-1.5 rounded-full bg-muted/35 px-2.5 py-0.5 ring-1 ring-inset",
    isDanger ? "text-destructive ring-destructive/30" : "text-muted-foreground/90 ring-border/45",
    props.wrapDetail ? "flex-wrap text-center" : "flex-wrap",
  );

  return (
    <div
      className={cn(
        "flex min-w-0 items-center gap-2 py-2.5 text-xs leading-4 text-muted-foreground",
        isDanger && "text-destructive",
        props.className,
      )}
    >
      <span
        aria-hidden="true"
        className={cn(
          "h-px flex-1 bg-gradient-to-r from-transparent",
          isDanger ? "via-destructive/30 to-destructive/30" : "via-border/55 to-border/55",
        )}
      />
      {props.onAction ? (
        <SharedTooltipTrigger
          render={
            <button
              type="button"
              aria-label={props.actionLabel}
              onClick={props.onAction}
              className={cn(
                pillClassName,
                "cursor-pointer transition-colors hover:bg-muted/65 hover:text-foreground hover:ring-border/75 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70",
              )}
            />
          }
          label={props.actionLabel}
        >
          {content}
        </SharedTooltipTrigger>
      ) : (
        <span className={pillClassName}>{content}</span>
      )}
      <span
        aria-hidden="true"
        className={cn(
          "h-px flex-1 bg-gradient-to-l from-transparent",
          isDanger ? "via-destructive/30 to-destructive/30" : "via-border/55 to-border/55",
        )}
      />
    </div>
  );
}
