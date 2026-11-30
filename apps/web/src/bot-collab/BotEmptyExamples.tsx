import { useGT } from "gt-react";
import { ArrowUpRightIcon } from "lucide-react";

/** Three things to ask a Bot, shown in an empty chat; a click puts the words in the composer. */
export function BotEmptyExamples(props: { readonly onPick: (text: string) => void }) {
  const gt = useGT();
  const examples = [
    gt("Summarize what changed in my project this week"),
    gt("Find the slowest part of my app and speed it up"),
    gt("Look through my open to-dos and tell me what to do next"),
  ];
  return (
    <ul className="m-0 flex w-full max-w-md list-none flex-col gap-2 p-0">
      {examples.map((example) => (
        <li key={example}>
          <button
            type="button"
            onClick={() => props.onPick(example)}
            className="group flex w-full cursor-pointer items-center justify-between gap-3 rounded-xl bg-muted/40 px-4 py-3 text-start text-sm text-foreground/90 outline-none transition-colors hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          >
            <span className="min-w-0 flex-1">{example}</span>
            <ArrowUpRightIcon
              aria-hidden="true"
              className="size-3.5 shrink-0 text-muted-foreground opacity-60 group-hover:opacity-100"
            />
          </button>
        </li>
      ))}
    </ul>
  );
}
