import { useMemo, useState } from "react";
import { nanoid } from "nanoid";
import { ExternalLink, Loader2, RefreshCw, SlidersHorizontal, Trash2 } from "lucide-react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { PRESETS, type ProviderPreset } from "../../engine/providers";
import type { GenParams, ModelInfo, ProviderConfig, ProviderFlavor, ProviderKind } from "../../engine/types";
import { useProviders } from "../../stores/providers";
import { Button } from "../common/Button";
import { ModelSettingsDialog } from "../params/ModelSettingsDialog";
import { Input, Select, inputClass } from "./Field";
import { cn } from "../../lib/cn";

export interface ProviderFormProps {
  providerId?: string;
  onDone(): void;
}

const KIND_LABEL: Record<ProviderKind, string> = { openai: "OpenAI-compatible", ollama: "Ollama", anthropic: "Anthropic", gemini: "Gemini" };

const FLAVOR_OPTIONS: Array<{ value: ProviderFlavor | ""; label: string }> = [
  { value: "", label: "Detect automatically" },
  { value: "llamacpp", label: "llama.cpp (llama-server)" },
  { value: "llamaswap", label: "llama-swap (llama-server per model)" },
  { value: "lmstudio", label: "LM Studio" },
  { value: "generic", label: "Other (standard API only)" },
];

function presetFor(p: ProviderConfig | undefined): ProviderPreset {
  if (!p) return PRESETS.find((x) => x.id === "ollama")!;
  return PRESETS.find((x) => x.kind === p.kind && x.baseUrl === p.baseUrl) ?? PRESETS.find((x) => x.kind === p.kind) ?? PRESETS[0];
}

/** Header names for the edit form; stored values stay in Credential Manager and are never rendered. */
const headersForDisplay = (h: Record<string, string> | undefined) =>
  h && Object.keys(h).length ? JSON.stringify(Object.fromEntries(Object.keys(h).map((k) => [k, ""])), null, 2) : "";

export function ProviderForm({ providerId, onDone }: ProviderFormProps) {
  const store = useProviders();
  const existing = providerId ? store.providers.find((p) => p.id === providerId) : undefined;
  const [presetId, setPresetId] = useState(presetFor(existing).id);
  const preset = useMemo(() => PRESETS.find((p) => p.id === presetId) ?? PRESETS[0], [presetId]);
  const [name, setName] = useState(existing?.name ?? preset.name);
  const [kind, setKind] = useState<ProviderKind>(existing?.kind ?? preset.kind);
  const [baseUrl, setBaseUrl] = useState(existing?.baseUrl ?? preset.baseUrl);
  const [apiKey, setApiKey] = useState("");
  const [clearKey, setClearKey] = useState(false);
  const [headers, setHeaders] = useState(headersForDisplay(existing?.headers));
  const [models, setModels] = useState<ModelInfo[]>(existing?.models ?? []);
  const [flavor, setFlavor] = useState<ProviderFlavor | undefined>(existing ? existing.flavor : presetFor(undefined).flavor);
  const [settingsFor, setSettingsFor] = useState<string | null>(null);
  const [newModel, setNewModel] = useState("");
  const [status, setStatus] = useState<{ ok: boolean; message: string } | null>(null);
  const [busy, setBusy] = useState<"test" | "refresh" | "save" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const id = useMemo(() => existing?.id ?? nanoid(), [existing?.id]);

  const applyPreset = (pid: string) => {
    const p = PRESETS.find((x) => x.id === pid);
    if (!p) return;
    setPresetId(pid);
    setKind(p.kind);
    setBaseUrl(p.baseUrl);
    setName(p.name);
    setHeaders(p.headers ? JSON.stringify(p.headers, null, 2) : "");
    setFlavor(p.flavor);
    setStatus(null);
  };

  const needsKey = preset.needsKey || kind === "anthropic" || kind === "gemini";
  const hasStoredKey = !!existing?.hasApiKey && !clearKey;

  const parseHeaders = (): Record<string, string> | undefined => {
    if (!headers.trim()) return undefined;
    const parsed = JSON.parse(headers) as Record<string, unknown>;
    const out = Object.fromEntries(Object.entries(parsed).map(([k, v]) => [k, String(v)]));
    // Blank values mean "keep the stored value" (the form only shows names). Typing a value replaces it.
    for (const [k, v] of Object.entries(out)) {
      if (v === "" && existing?.headers?.[k]) out[k] = existing.headers[k];
    }
    return out;
  };

  const draft = (withHeaders = true): ProviderConfig => ({
    id,
    kind,
    name: name.trim() || preset.name,
    baseUrl: baseUrl.trim(),
    hasApiKey: hasStoredKey || !!apiKey.trim(),
    enabled: existing?.enabled ?? true,
    models,
    headers: withHeaders ? parseHeaders() : undefined,
    ...(kind === "openai" && flavor ? { flavor } : {}),
  });

  const run = async (what: "test" | "refresh" | "save") => {
    setBusy(what);
    setError(null);
    try {
      if (what === "test") {
        const res = await store.testConnection(draft(), apiKey.trim() || undefined);
        if (res.flavor) setFlavor(res.flavor);
        setStatus(res);
      } else if (what === "refresh") {
        // Save first so refreshModels can read the key from the store.
        await store.save(draft(), apiKey.trim() ? apiKey.trim() : clearKey ? null : undefined);
        setApiKey("");
        setClearKey(false);
        const fresh = await store.refreshModels(id);
        setModels(fresh);
        setFlavor(useProviders.getState().find(id)?.flavor);
        setStatus({ ok: true, message: `Found ${fresh.length} model${fresh.length === 1 ? "" : "s"}.` });
      } else {
        await store.save(draft(), apiKey.trim() ? apiKey.trim() : clearKey ? null : undefined);
        onDone();
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      setError(msg);
      if (what !== "save") setStatus({ ok: false, message: msg });
    } finally {
      setBusy(null);
    }
  };

  const setFlag = (mid: string, key: "vision" | "tools", value: boolean) =>
    setModels((ms) => ms.map((m) => (m.id === mid ? { ...m, [key]: value } : m)));

  const saveModelParams = async (mid: string, params: GenParams | undefined) => {
    setModels((ms) => ms.map((m) => (m.id === mid ? withParams(m, params) : m)));
    // Saved providers take effect right away; a new one gets it with the form's Save.
    if (useProviders.getState().find(id)?.models.some((m) => m.id === mid)) await store.setModelParams(id, mid, params);
  };
  const settingsModel = settingsFor ? models.find((m) => m.id === settingsFor) : undefined;

  const addModel = () => {
    const mid = newModel.trim();
    if (!mid || models.some((m) => m.id === mid)) return;
    setModels((ms) => [...ms, { id: mid, tools: true, vision: false }]);
    setNewModel("");
  };

  return (
    <form
      className="flex flex-col gap-4"
      onSubmit={(e) => {
        e.preventDefault();
        void run("save");
      }}
    >
      <div className="grid grid-cols-2 gap-4">
        <div className="flex flex-col gap-1 text-sm">
          <label htmlFor="pf-preset" className="font-medium">Preset</label>
          <Select id="pf-preset" value={presetId} onChange={(e) => applyPreset(e.target.value)} disabled={!!existing}>
            {PRESETS.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </Select>
        </div>
        <div className="flex flex-col gap-1 text-sm">
          <label htmlFor="pf-kind" className="font-medium">API type</label>
          <Select id="pf-kind" value={kind} onChange={(e) => setKind(e.target.value as ProviderKind)}>
            {(Object.keys(KIND_LABEL) as ProviderKind[]).map((k) => (
              <option key={k} value={k}>
                {KIND_LABEL[k]}
              </option>
            ))}
          </Select>
        </div>
        <div className="flex flex-col gap-1 text-sm">
          <label htmlFor="pf-name" className="font-medium">Name</label>
          <Input id="pf-name" value={name} onChange={(e) => setName(e.target.value)} placeholder="Display name" />
        </div>
        <div className="flex flex-col gap-1 text-sm">
          <label htmlFor="pf-url" className="font-medium">Base URL</label>
          <Input
            id="pf-url"
            value={baseUrl}
            onChange={(e) => {
              setBaseUrl(e.target.value);
              setFlavor(undefined); // possibly a different server: detect again
            }}
            placeholder="https://…"
            spellCheck={false}
          />
        </div>
        {kind === "openai" && (
          <div className="col-span-2 flex flex-col gap-1 text-sm">
            <label htmlFor="pf-flavor" className="font-medium">Server type</label>
            <Select id="pf-flavor" value={flavor ?? ""} onChange={(e) => setFlavor((e.target.value || undefined) as ProviderFlavor | undefined)}>
              {FLAVOR_OPTIONS.map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
            </Select>
            <span className="text-xs text-tertiary">Extra sampler settings (top-k, min-p, DRY…) are only sent to llama.cpp, llama-swap and LM Studio.</span>
          </div>
        )}
        {/* Always offered: local servers can be started with a key too (llama-server --api-key, LM Studio, vLLM…). */}
        <div className="col-span-2 flex flex-col gap-1 text-sm">
          <span className="flex items-center justify-between font-medium">
            <label htmlFor="pf-key">
              API key{!needsKey && <span className="font-normal text-tertiary"> (optional)</span>}
            </label>
            {preset.keyUrl && (
              <button type="button" onClick={() => void openUrl(preset.keyUrl!)} className="flex items-center gap-1 text-xs font-normal text-link">
                Get a key <ExternalLink className="h-3 w-3" />
              </button>
            )}
          </span>
          <Input
            id="pf-key"
            type="password"
            autoComplete="off"
            value={apiKey}
            onChange={(e) => setApiKey(e.target.value)}
            placeholder={hasStoredKey ? "•••••••• (stored — enter a new key to replace)" : needsKey ? "sk-…" : "Only if your server requires one"}
          />
          <span className="flex items-center justify-between text-xs text-tertiary">
            <span>Stored in Windows Credential Manager, never in plain text.</span>
            {hasStoredKey && (
              <button type="button" className="underline" onClick={() => setClearKey(true)}>
                Remove stored key
              </button>
            )}
          </span>
        </div>
        <details className="col-span-2 text-sm">
          <summary className="cursor-pointer text-secondary">Extra headers (JSON)</summary>
          <textarea
            aria-label="Extra headers"
            value={headers}
            onChange={(e) => setHeaders(e.target.value)}
            rows={3}
            spellCheck={false}
            placeholder={'{ "HTTP-Referer": "https://…" }'}
            className={cn(inputClass, "mt-2 h-auto w-full py-2 font-mono text-xs")}
          />
          <p className="mt-1 text-xs text-secondary">
            Values are kept in Windows Credential Manager, like the API key, and are not shown here. Leave a value empty to keep the
            stored one, or type a new value to replace it.
          </p>
        </details>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <Button variant="secondary" size="sm" disabled={busy !== null} onClick={() => void run("test")}>
          {busy === "test" ? <Loader2 className="spin h-4 w-4" /> : null} Test connection
        </Button>
        <Button variant="secondary" size="sm" disabled={busy !== null} onClick={() => void run("refresh")}>
          {busy === "refresh" ? <Loader2 className="spin h-4 w-4" /> : <RefreshCw className="h-4 w-4" />} Refresh models
        </Button>
        {status && <span className={cn("text-xs", status.ok ? "text-emerald-600" : "text-danger")}>{status.message}</span>}
      </div>

      <div className="overflow-hidden rounded-xl border border-line">
        <div className="max-h-64 overflow-auto">
          <table className="w-full table-fixed text-sm">
            <thead className="sticky top-0 z-10 bg-main text-xs font-semibold text-tertiary">
              <tr className="border-b border-line">
                <th className="px-3 py-2 text-left font-semibold">Models ({models.length})</th>
                <th className="w-16 py-2 text-center font-semibold" title="Model accepts image input">Vision</th>
                <th className="w-16 py-2 text-center font-semibold" title="Model supports tool / function calling">Tools</th>
                <th className="w-10 py-2" aria-label="Settings" />
                <th className="w-10 py-2" aria-label="Remove" />
              </tr>
            </thead>
            {models.length > 0 && (
              <tbody>
                {models.map((m) => (
                  <tr key={m.id} className="border-b border-line last:border-0">
                    <td className="px-3 py-1.5">
                      <span className="block truncate text-primary">{m.id}</span>
                      {m.label && <span className="block truncate text-xs text-tertiary">{m.label}</span>}
                    </td>
                    <td className="text-center">
                      <input type="checkbox" aria-label="vision" title="Accepts image input" checked={!!m.vision} onChange={(e) => setFlag(m.id, "vision", e.target.checked)} />
                    </td>
                    <td className="text-center">
                      <input type="checkbox" aria-label="tools" title="Supports tool / function calling" checked={m.tools !== false} onChange={(e) => setFlag(m.id, "tools", e.target.checked)} />
                    </td>
                    <td className="text-center">
                      <button
                        type="button"
                        aria-label={`Settings for ${m.id}`}
                        title={m.params ? "Model settings (customised)" : "Model settings"}
                        className={m.params ? "text-primary" : "text-tertiary hover:text-primary"}
                        onClick={() => setSettingsFor(m.id)}
                      >
                        <SlidersHorizontal className="h-3.5 w-3.5" />
                      </button>
                    </td>
                    <td className="text-center">
                      <button type="button" aria-label={`Remove ${m.id}`} className="text-tertiary hover:text-danger" onClick={() => setModels((ms) => ms.filter((x) => x.id !== m.id))}>
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            )}
          </table>
          {models.length === 0 && (
            <p className="px-3 py-4 text-center text-xs text-tertiary">No models yet. Refresh models, or add an id by hand below.</p>
          )}
        </div>
        <div className="flex items-center gap-2 border-t border-line p-2">
          <Input
            aria-label="Add model id"
            value={newModel}
            onChange={(e) => setNewModel(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                addModel();
              }
            }}
            placeholder="Add a model id by hand, e.g. qwen2.5-7b-instruct"
            className="h-8 flex-1 text-xs"
          />
          <Button variant="secondary" size="sm" onClick={addModel} disabled={!newModel.trim()}>
            Add
          </Button>
        </div>
      </div>

      {error && <p className="text-xs text-danger">{error}</p>}

      {settingsModel && (
        <ModelSettingsDialog
          open
          onClose={() => setSettingsFor(null)}
          provider={draft(false)}
          model={settingsModel}
          onSave={(params) => saveModelParams(settingsModel.id, params)}
        />
      )}

      <div className="flex justify-end gap-2">
        <Button variant="secondary" onClick={onDone}>
          Cancel
        </Button>
        <Button variant="primary" type="submit" disabled={busy !== null || !baseUrl.trim()}>
          {busy === "save" ? <Loader2 className="spin h-4 w-4" /> : null} Save
        </Button>
      </div>
    </form>
  );
}

function withParams(m: ModelInfo, params: GenParams | undefined): ModelInfo {
  const { params: _old, ...rest } = m;
  return params ? { ...rest, params } : rest;
}
