import { useState } from "react";

export function WarningsFooter({ warnings }: { warnings: string[] }) {
  const [open, setOpen] = useState(false);
  if (warnings.length === 0) return null;

  return (
    <footer className="mt-8">
      <div className="rounded-[2px] border border-[var(--border)] bg-[var(--surface)]">
        <button
          type="button"
          className="flex w-full items-center justify-between gap-4 px-4 py-3 text-left"
          aria-expanded={open}
          aria-controls="warnings-list"
          onClick={() => setOpen((value) => !value)}
        >
          <span className="flex items-center gap-2.5">
            <span className="inline-block h-1.5 w-1.5 bg-[var(--cost)]" aria-hidden="true" />
            <span className="font-mono text-[10.5px] font-medium uppercase tracking-[0.1em] text-[var(--ink)]">
              Warnings
            </span>
            <span className="font-mono text-[10.5px] text-[var(--muted)] tnum">{warnings.length}</span>
          </span>
          <span className="font-mono text-[10px] text-[var(--muted)]">{open ? "Hide" : "Show"}</span>
        </button>

        {open ? (
          <ul id="warnings-list" className="space-y-1.5 border-t border-[var(--border)] px-4 py-3">
            {warnings.map((warning, index) => (
              <li
                key={`${index}-${warning}`}
                className="break-words font-mono text-[11px] leading-relaxed text-[var(--ink)]"
              >
                {warning}
              </li>
            ))}
          </ul>
        ) : null}
      </div>
    </footer>
  );
}
