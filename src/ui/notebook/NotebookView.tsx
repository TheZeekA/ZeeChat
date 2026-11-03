// Notebook (raw completion) view: a plain-text document the model continues from the cursor.

import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { NotebookPen, PanelLeft, Play, Plus, SlidersHorizontal, Square, Undo2, X } from "lucide-react";
import { completionBackend, DEFAULT_NOTEBOOK_MAX_TOKENS } from "../../engine/notebook";
import { resolveParams, supportedParams, type ParamKey } from "../../engine/params";
import type { GenParams, ProviderConfig } from "../../engine/types";
import { cn } from "../../lib/cn";
import { completionProviders, useNotebooks } from "../../stores/notebooks";
import { useProviders } from "../../stores/providers";
import { useSettings } from "../../stores/settings";
import { useUi } from "../../stores/ui";
import { Button } from "../common/Button";
import { Tooltip } from "../common/Tooltip";
import { ParamsEditor } from "../params/ParamsEditor";
import { NotebookHelpButton } from "./NotebookHelp";
import { Select } from "../settings/Field";

/** Params a raw completion can use, per backend (no thinking / response format / chat-only fields). */
const NOTEBOOK_PARAMS: ReadonlySet<ParamKey> = new Set<ParamKey>([
  "temperature",
  "topP",
  "topK",
  "minP",
  "repeatPenalty",
  "repeatLastN",
  "presencePenalty",
  "frequencyPenalty",
  "seed",
  "stop",
  "maxTokens",
  "dryMultiplier",
  "dryBase",
  "dryAllowedLength",
  "xtcProbability",
  "xtcThreshold",
  "topNSigma",
]);

export function notebookFields(cfg: Pick<ProviderConfig, "kind" | "flavor">): ReadonlySet<ParamKey> {
  const supported = supportedParams(cfg.kind, cfg.flavor);
  const out = new Set<ParamKey>([...supported].filter((k) => NOTEBOOK_PARAMS.has(k)));
  if (cfg.kind === "ollama") {
    out.add("numCtx");
    out.add("keepAlive");
  }
  return out;
}

const targetKey = (providerId: string, modelId: string) => `${providerId}::${modelId}`;

function ModelSelect({ providerId, modelId, onChange }: { providerId: string | null; modelId: string | null; onChange(p: string, m: string): void }) {
  const providers = useProviders((s) => s.providers);
  const options = useMemo(() => completionProviders(providers), [providers]);
  const value = providerId && modelId ? targetKey(providerId, modelId) : "";
  const known = options.some((p) => p.id === providerId && p.models.some((m) => m.id === modelId));
  // Shown greyed out so it's clear why e.g. Gemini or Claude models are missing.
  const excluded = useMemo(() => providers.filter((p) => p.enabled && !completionBackend(p) && p.models.length), [providers]);
  const empty = !options.some((p) => p.models.length);
  return (
    <Select
      aria-label="Notebook model"
      className="h-8 max-w-[260px] text-sm"
      value={empty && !value ? "" : value}
      onChange={(e) => {
        const [p, ...rest] = e.target.value.split("::");
        if (p) onChange(p, rest.join("::"));
      }}
    >
      {!value && <option value="">{empty ? "No compatible models" : "Choose a model…"}</option>}
      {value && !known && <option value={value}>{modelId}</option>}
      {options.map((p) => (
        <optgroup key={p.id} label={p.name}>
          {p.models.map((m) => (
            <option key={m.id} value={targetKey(p.id, m.id)}>
              {m.label ?? m.id}
            </option>
          ))}
        </optgroup>
      ))}
      {excluded.map((p) => (
        <optgroup key={p.id} label={`${p.name}: no raw-completion API`} disabled>
          {p.models.map((m) => (
            <option key={m.id} value={targetKey(p.id, m.id)} disabled>
              {m.label ?? m.id}
            </option>
          ))}
        </optgroup>
      ))}
    </Select>
  );
}

function EmptyNotebooks() {
  const sidebarOpen = useUi((s) => s.sidebarOpen);
  return (
    <div className="flex h-full flex-col">
      {!sidebarOpen && (
        <div className="flex h-12 items-center px-2">
          <Button variant="icon" aria-label="Open sidebar" onClick={useUi.getState().toggleSidebar}>
            <PanelLeft className="h-5 w-5" />
          </Button>
        </div>
      )}
      <div className="flex flex-1 flex-col items-center justify-center gap-3 px-6 text-center">
        <NotebookPen className="h-8 w-8 text-tertiary" />
        <h2 className="text-lg font-semibold">Notebooks</h2>
        <p className="max-w-md text-sm text-secondary">
          A plain-text document the model continues from your cursor: no chat roles, no template. Use it for base (non-chat) models,
          story and document drafting, few-shot prompts, or seeing exactly how a model continues a prompt. Works with Ollama, llama.cpp,
          llama-swap, LM Studio and OpenAI-compatible servers with <code>/completions</code>; not with Gemini or Claude.
        </p>
        <Button variant="primary" onClick={() => void useNotebooks.getState().create()}>
          <Plus className="h-4 w-4" /> New notebook
        </Button>
        <NotebookHelpButton asLink />
      </div>
    </div>
  );
}

export function NotebookView() {
  const activeId = useNotebooks((s) => s.activeId);
  const nb = useNotebooks((s) => s.items.find((n) => n.id === s.activeId));
  const generating = useNotebooks((s) => s.generating);
  const error = useNotebooks((s) => s.error);
  const saveError = useNotebooks((s) => s.saveError);
  const usage = useNotebooks((s) => s.usage);
  const last = useNotebooks((s) => s.last);
  const sidebarOpen = useUi((s) => s.sidebarOpen);
  const settings = useSettings((s) => s.settings);
  const cfg = useProviders((s) => (nb?.providerId ? s.providers.find((p) => p.id === nb.providerId) : undefined));
  const noModels = useProviders((s) => !completionProviders(s.providers).some((p) => p.models.length));
  const [paramsOpen, setParamsOpen] = useState(false);
  const [title, setTitle] = useState(nb?.title ?? "");
  const editor = useRef<HTMLTextAreaElement>(null);

  useEffect(() => setTitle(nb?.title ?? ""), [nb?.id, nb?.title]);
  useEffect(() => {
    if (!activeId) return;
    const el = editor.current;
    if (!el) return;
    el.focus();
    // Opening a notebook should continue from the end, not from an implicit caret at position 0.
    const end = nb?.content.length ?? 0;
    el.setSelectionRange(end, end);
  }, [activeId, nb?.id]); // eslint-disable-line react-hooks/exhaustive-deps -- only on open, not per edit
  // Caret after the generated text, so Ctrl+Enter keeps going from there.
  useEffect(() => {
    if (!generating && last && editor.current) {
      editor.current.focus();
      editor.current.setSelectionRange(last.end, last.end);
    }
  }, [generating]); // eslint-disable-line react-hooks/exhaustive-deps
  // Follow the text while it streams in at the end.
  useEffect(() => {
    const el = editor.current;
    if (generating && el && last && last.end >= (nb?.content.length ?? 0) - 1) el.scrollTop = el.scrollHeight;
  }, [nb?.content, generating, last]);
  useEffect(() => () => void useNotebooks.getState().flush(), []);

  const fields = useMemo(() => (cfg ? notebookFields(cfg) : new Set<ParamKey>()), [cfg]);
  const inherited = useMemo<GenParams>(() => {
    if (!cfg || !nb?.modelId) return { maxTokens: DEFAULT_NOTEBOOK_MAX_TOKENS };
    const model = cfg.models.find((m) => m.id === nb.modelId);
    const { think: _t, ...rest } = resolveParams({ modelId: nb.modelId, model, settings });
    return { ...rest, maxTokens: rest.maxTokens ?? DEFAULT_NOTEBOOK_MAX_TOKENS };
  }, [cfg, nb?.modelId, settings]);

  if (!nb) return <EmptyNotebooks />;

  const store = useNotebooks.getState();
  const unsupported = cfg && !completionBackend(cfg);
  const generate = () => void store.generate(editor.current?.selectionEnd ?? nb.content.length);
  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      if (!generating) generate();
    } else if (e.key === "Escape" && generating) {
      e.preventDefault();
      store.stop();
    } else if (e.key === "z" && (e.ctrlKey || e.metaKey) && !e.shiftKey && last && !generating) {
      // The textarea's own undo history doesn't cover programmatic inserts.
      e.preventDefault();
      store.undo();
    }
  };
  const commitTitle = () => {
    if (title.trim() !== nb.title) store.rename(nb.id, title);
  };

  return (
    <div className="flex h-full flex-col">
      <div className="flex h-12 shrink-0 items-center gap-2 px-2">
        {!sidebarOpen && (
          <Button variant="icon" aria-label="Open sidebar" onClick={useUi.getState().toggleSidebar}>
            <PanelLeft className="h-5 w-5" />
          </Button>
        )}
        <NotebookPen className="ml-1 h-4 w-4 shrink-0 text-tertiary" />
        <input
          aria-label="Notebook title"
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          onBlur={commitTitle}
          onKeyDown={(e) => {
            if (e.key === "Enter") (e.target as HTMLInputElement).blur();
          }}
          className="selectable min-w-0 flex-1 truncate rounded-md bg-transparent px-1.5 py-1 text-sm font-medium text-primary outline-none hover:bg-hover focus:bg-hover"
        />
        <NotebookHelpButton />
        <ModelSelect providerId={nb.providerId} modelId={nb.modelId} onChange={(p, m) => store.setModel(p, m)} />
        <Tooltip label="Generation settings" side="bottom">
          <Button
            variant="icon"
            aria-label="Generation settings"
            aria-pressed={paramsOpen}
            className={cn(paramsOpen && "bg-active text-primary")}
            onClick={() => setParamsOpen((v) => !v)}
          >
            <SlidersHorizontal className="h-4.5 w-4.5" />
          </Button>
        </Tooltip>
        <Tooltip label="Undo last generation (Ctrl+Z)" side="bottom">
          <Button variant="icon" aria-label="Undo last generation" disabled={!last || generating} onClick={() => store.undo()}>
            <Undo2 className="h-4.5 w-4.5" />
          </Button>
        </Tooltip>
        {generating ? (
          <Button variant="primary" size="sm" aria-label="Stop generating" onClick={() => store.stop()}>
            <Square className="h-3.5 w-3.5 fill-current" /> Stop
          </Button>
        ) : (
          <Tooltip label="Continue from the cursor (Ctrl+Enter)" side="bottom">
            <Button variant="primary" size="sm" aria-label="Generate" disabled={!nb.modelId || !!unsupported} onClick={generate}>
              <Play className="h-3.5 w-3.5 fill-current" /> Generate
            </Button>
          </Tooltip>
        )}
      </div>

      <div className="flex min-h-0 flex-1 gap-0 border-t border-line">
        <textarea
          ref={editor}
          aria-label="Notebook text"
          spellCheck={false}
          readOnly={generating}
          value={nb.content}
          placeholder={"Write the beginning of a story, a document, code… then press Ctrl+Enter.\nThe text before the cursor is sent as the prompt, exactly as written."}
          onChange={(e) => store.setContent(e.target.value)}
          onKeyDown={onKeyDown}
          className={cn(
            "selectable min-h-0 flex-1 resize-none bg-main px-6 py-4 font-mono text-[13.5px] leading-relaxed text-primary outline-none placeholder:text-tertiary",
            generating && "caret-transparent",
          )}
        />
        {paramsOpen && (
          <aside className="w-[320px] shrink-0 overflow-y-auto border-l border-line px-4 py-3" aria-label="Generation settings">
            <div className="mb-2 flex items-center justify-between">
              <h3 className="text-sm font-semibold">Generation</h3>
              <Button variant="icon" size="sm" aria-label="Close generation settings" onClick={() => setParamsOpen(false)}>
                <X className="h-4 w-4" />
              </Button>
            </div>
            {cfg ? (
              <ParamsEditor
                value={nb.params ?? {}}
                inherited={inherited}
                onChange={(p) => store.setParams(p)}
                fields={fields}
                idPrefix="notebook"
                maxContext={cfg.models.find((m) => m.id === nb.modelId)?.contextLength}
              />
            ) : (
              <p className="text-sm text-secondary">Pick a model to see its settings.</p>
            )}
          </aside>
        )}
      </div>

      <div className="flex min-h-8 shrink-0 items-center gap-3 border-t border-line px-4 py-1.5 text-xs text-tertiary">
        {error ? (
          <span className="flex min-w-0 flex-1 items-center gap-2 text-danger" role="alert">
            <span className="min-w-0 truncate">{error}</span>
            <button type="button" className="underline" onClick={() => store.clearError()}>
              dismiss
            </button>
          </span>
        ) : unsupported ? (
          <span className="flex-1 text-danger">{cfg?.name} has no raw-completion API. Pick an Ollama or OpenAI-compatible model.</span>
        ) : noModels ? (
          <span className="flex flex-1 items-center gap-2">
            <span>
              Notebooks need a model with a raw-completion API: Ollama, llama.cpp, llama-swap, LM Studio or another OpenAI-compatible server.
              Gemini and Claude don't offer one.
            </span>
            <button type="button" className="shrink-0 text-link underline" onClick={() => useUi.getState().openSettings("providers")}>
              Add a provider
            </button>
          </span>
        ) : (
          <span className="flex-1">
            {generating ? "Generating… (Esc to stop)" : "Ctrl+Enter continues from the cursor · the text before it is the prompt"}
          </span>
        )}
        {saveError && (
          <span className="flex min-w-0 items-center gap-2 text-danger" role="alert">
            <span className="min-w-0 truncate">{saveError}</span>
            <button type="button" className="underline" onClick={() => store.clearSaveError()}>
              dismiss
            </button>
          </span>
        )}
        {usage && !generating && (
          <span>
            {usage.tokensOut !== undefined && `${usage.tokensOut} tokens`}
            {usage.tokensPerSecond !== undefined
              ? ` · ${usage.tokensPerSecond} tok/s`
              : usage.tokensOut && usage.evalMs
                ? ` · ${Math.round((usage.tokensOut / (usage.evalMs / 1000)) * 10) / 10} tok/s`
                : ""}
          </span>
        )}
        <span>{nb.content.length.toLocaleString()} chars</span>
      </div>
    </div>
  );
}
