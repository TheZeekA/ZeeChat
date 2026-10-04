// Collapsible cheat sheet of server settings that matter for speed and memory, with copy buttons.

import { useState } from "react";
import { Check, ChevronRight, Copy } from "lucide-react";
import { cn } from "../../lib/cn";

interface Tip {
  code: string;
  text: string;
}

export const OLLAMA_TIPS: Tip[] = [
  { code: "OLLAMA_FLASH_ATTENTION=1", text: "Flash attention: less memory per token of context and faster long prompts." },
  { code: "OLLAMA_KV_CACHE_TYPE=q8_0", text: "Halves KV-cache memory with negligible quality loss (needs flash attention). q4_0 saves more." },
  { code: "OLLAMA_CONTEXT_LENGTH=8192", text: "Default context window for requests that don't set num_ctx (ZeeChat always sets it)." },
  { code: "OLLAMA_NUM_PARALLEL=1", text: "Parallel requests per model; each slot multiplies the KV cache, so 1 saves VRAM." },
  { code: "OLLAMA_KEEP_ALIVE=30m", text: "How long models stay loaded after the last request (-1 = forever)." },
  { code: "OLLAMA_MAX_LOADED_MODELS=1", text: "How many models may be loaded at once; 1 avoids splitting VRAM between models." },
];

export const LLAMA_TIPS: Tip[] = [
  { code: "--jinja", text: "Use the model's own chat template (needed for tool calling and reasoning)." },
  { code: "-fa on", text: "Flash attention: less memory per token and faster prompt processing." },
  { code: "-ctk q8_0 -ctv q8_0", text: "Quantised KV cache: about half the memory of f16 (V-cache quantisation needs -fa)." },
  { code: "-c 16384", text: "Context size in tokens; ZeeChat reads it from /props for the context meter." },
  { code: "--slot-save-path ./slots", text: "Allows saving and restoring prompt caches per slot." },
  { code: "--metrics", text: "Prometheus metrics at /metrics (tokens/s, KV-cache usage)." },
  { code: "llama-server --models-dir ./models", text: "Router mode: start without -m to list models and load/unload them from this tab." },
];

function CopyButton({ text }: { text: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      type="button"
      aria-label={`Copy ${text}`}
      title="Copy"
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(text);
          setDone(true);
          setTimeout(() => setDone(false), 1200);
        } catch {
          // clipboard unavailable
        }
      }}
      className="shrink-0 rounded-md p-1 text-tertiary hover:bg-hover hover:text-primary"
    >
      {done ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
    </button>
  );
}

function TipList({ title, tips }: { title: string; tips: Tip[] }) {
  return (
    <div>
      <h4 className="pb-1 pt-2 text-xs font-semibold uppercase tracking-wide text-tertiary">{title}</h4>
      <ul className="flex flex-col gap-1.5">
        {tips.map((t) => (
          <li key={t.code} className="flex items-start gap-2">
            <code className="selectable shrink-0 rounded bg-code px-1.5 py-0.5 font-mono text-xs text-primary">{t.code}</code>
            <CopyButton text={t.code} />
            <span className="min-w-0 text-xs text-secondary">{t.text}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

export function ServerTips({ backend }: { backend?: "ollama" | "llamacpp" | "lmstudio" }) {
  const [open, setOpen] = useState(false);
  return (
    <section className="mt-4 rounded-xl border border-line">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        className="flex w-full items-center gap-2 px-3 py-2.5 text-left text-sm font-medium text-primary hover:bg-hover"
      >
        <ChevronRight className={cn("h-4 w-4 text-secondary transition-transform", open && "rotate-90")} />
        Server tips
        <span className="text-xs font-normal text-tertiary">settings that save memory and speed things up</span>
      </button>
      {open && (
        <div className="flex flex-col gap-2 px-3 pb-3">
          {(backend === "ollama" || !backend) && <TipList title="Ollama (environment variables)" tips={OLLAMA_TIPS} />}
          {(backend === "llamacpp" || !backend) && <TipList title="llama-server (flags)" tips={LLAMA_TIPS} />}
          {backend === "lmstudio" && (
            <p className="text-xs text-tertiary">LM Studio exposes the same options (flash attention, KV-cache quantisation, context length) in its model load settings.</p>
          )}
        </div>
      )}
    </section>
  );
}
