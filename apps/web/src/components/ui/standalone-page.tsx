import type { ReactNode } from "react";
import {
  FORK_APP_NAME,
  FORK_APP_SHORT_NAME,
  FORK_APP_SUFFIX_NAME,
} from "@t3tools/shared/forkBrand";

export function StandalonePage({ children }: { readonly children: ReactNode }) {
  return (
    // The page owns scrolling because root cannot scroll; safe centering keeps oversized cards top-aligned.
    <div className="flex h-full items-center-safe justify-center overflow-y-auto scrollbar-gutter-both bg-background px-4 py-10 text-foreground sm:px-6">
      <section className="dialog-glass w-full max-w-xl rounded-2xl border p-6">{children}</section>
    </div>
  );
}

export function StandalonePageHeader({
  context,
  title,
  description,
}: {
  readonly context?: ReactNode;
  readonly title: ReactNode;
  readonly description: ReactNode;
}) {
  return (
    <>
      <div className="flex items-baseline justify-between gap-3 text-muted-foreground">
        <span
          className="flex items-baseline gap-1.5 text-lg tracking-tight"
          role="img"
          aria-label={FORK_APP_NAME}
        >
          <span className="font-semibold text-foreground">{FORK_APP_SHORT_NAME}</span>
          <span className="font-medium">{FORK_APP_SUFFIX_NAME}</span>
        </span>
        {context ? <span className="text-sm">{context}</span> : null}
      </div>
      <h1 className="mt-6 text-xl leading-tight font-semibold">{title}</h1>
      <p className="mt-2 text-sm text-muted-foreground">{description}</p>
    </>
  );
}
