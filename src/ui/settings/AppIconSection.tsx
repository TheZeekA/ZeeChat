import { Loader2 } from "lucide-react";
import { useEffect, useState } from "react";
import { appIcon, toAppError } from "../../engine/ipc";
import { cn } from "../../lib/cn";
import { useSettings } from "../../stores/settings";
import { Button } from "../common/Button";
import { appIconSvg, normalizeHex, renderAppIconPngs, SYMBOL_SWATCHES, type AppIconChoice, type AppIconVariant } from "../common/appIcon";
import { Section } from "./Field";

const VARIANTS: { id: AppIconVariant; label: string }[] = [
  { id: "classic", label: "Classic" },
  { id: "light", label: "Light" },
  { id: "symbol", label: "Symbol" },
];

const svgUrl = (choice: AppIconChoice) => `data:image/svg+xml;charset=utf-8,${encodeURIComponent(appIconSvg(choice, 64))}`;

export function AppIconSection() {
  const saved = useSettings((s) => s.settings.appIcon);
  const update = useSettings((s) => s.update);
  const [draft, setDraft] = useState<AppIconChoice>(saved);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<{ tone: "ok" | "warn" | "error"; text: string }>();
  useEffect(() => setDraft(saved), [saved]);

  const color = normalizeHex(draft.color) ?? SYMBOL_SWATCHES[0];

  async function apply() {
    setBusy(true);
    setStatus(undefined);
    try {
      const pngs = draft.variant === "classic" ? [] : await renderAppIconPngs(draft);
      const result = await appIcon.apply(pngs);
      await update({ appIcon: draft });
      if (result.elevationDeclined) {
        setStatus({ tone: "warn", text: "Window icon updated. Start menu and desktop shortcuts were left unchanged because admin permission was declined." });
      } else {
        const n = result.shortcutsUpdated;
        setStatus({ tone: "ok", text: n > 0 ? `Icon applied and ${n} shortcut${n === 1 ? "" : "s"} updated.` : "Icon applied." });
      }
    } catch (e) {
      setStatus({ tone: "error", text: `Could not apply the icon: ${toAppError(e).message}` });
    } finally {
      setBusy(false);
    }
  }

  return (
    <Section title="App icon">
      <div className="py-3">
        <div role="radiogroup" aria-label="App icon" className="flex gap-3">
          {VARIANTS.map((v) => {
            const selected = draft.variant === v.id;
            return (
              <button
                key={v.id}
                type="button"
                role="radio"
                aria-checked={selected}
                onClick={() => setDraft({ ...draft, variant: v.id })}
                className={cn(
                  "flex w-24 flex-col items-center gap-2 rounded-xl border p-3 text-xs text-secondary transition-colors",
                  // checkerboard so the transparent symbol reads as transparent
                  "bg-[length:12px_12px] bg-[position:0_0,6px_6px] [background-image:linear-gradient(45deg,rgba(128,128,128,.12)_25%,transparent_25%,transparent_75%,rgba(128,128,128,.12)_75%),linear-gradient(45deg,rgba(128,128,128,.12)_25%,transparent_25%,transparent_75%,rgba(128,128,128,.12)_75%)]",
                  selected ? "border-[#ff1744] ring-2 ring-[#ff1744]/40 text-primary" : "border-line-strong hover:border-tertiary",
                )}
              >
                <img src={svgUrl({ variant: v.id, color })} alt="" width={56} height={56} draggable={false} className="drop-shadow-[0_1px_2px_rgba(0,0,0,0.25)]" />
                {v.label}
              </button>
            );
          })}
        </div>

        {draft.variant === "symbol" && (
          <div className="mt-4 flex flex-wrap items-center gap-2" role="group" aria-label="Symbol colour">
            {SYMBOL_SWATCHES.map((c) => (
              <button
                key={c}
                type="button"
                aria-label={`Colour ${c}`}
                aria-pressed={color === c}
                onClick={() => setDraft({ ...draft, color: c })}
                className={cn("h-7 w-7 rounded-full border border-line-strong", color === c && "ring-2 ring-primary ring-offset-2 ring-offset-main")}
                style={{ backgroundColor: c }}
              />
            ))}
            <label className="ml-2 flex items-center gap-2 text-xs text-secondary">
              Custom
              <input
                type="color"
                aria-label="Custom colour"
                value={color.toLowerCase()}
                onChange={(e) => setDraft({ ...draft, color: normalizeHex(e.target.value) ?? color })}
                className="h-7 w-10 cursor-pointer rounded border border-line-strong bg-transparent"
              />
            </label>
          </div>
        )}

        <div className="mt-4 flex items-center gap-3">
          <Button variant="primary" onClick={() => void apply()} disabled={busy}>
            {busy ? <Loader2 className="spin h-4 w-4" /> : null} Apply
          </Button>
          <p className="text-xs text-secondary">Changes the window icon now and updates ZeeChat's shortcuts (Start menu and desktop ask for admin permission). Windows shows the new taskbar icon after you next sign in.</p>
        </div>
        {status && (
          <p role="status" className={cn("mt-2 text-xs", status.tone === "ok" ? "text-secondary" : "text-danger")}>
            {status.text}
          </p>
        )}
      </div>
    </Section>
  );
}
