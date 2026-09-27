import { useState } from "react";
import { KeyRound, Pencil, Plus, Trash2 } from "lucide-react";
import type { ProviderConfig } from "../../engine/types";
import { useProviders } from "../../stores/providers";
import { Button } from "../common/Button";
import { ConfirmDialog } from "../common/Modal";
import { Switch } from "../common/Switch";
import { ProviderForm } from "./ProviderForm";

const KIND_BADGE: Record<string, string> = { openai: "OpenAI-compatible", ollama: "Ollama", anthropic: "Anthropic", gemini: "Gemini" };

export function ProvidersTab() {
  const providers = useProviders((s) => s.providers);
  const save = useProviders((s) => s.save);
  const remove = useProviders((s) => s.remove);
  const [editing, setEditing] = useState<string | "new" | null>(null);
  const [confirm, setConfirm] = useState<ProviderConfig | null>(null);

  if (editing) {
    return (
      <div>
        <h3 className="mb-4 text-base font-semibold">{editing === "new" ? "Add provider" : "Edit provider"}</h3>
        <ProviderForm providerId={editing === "new" ? undefined : editing} onDone={() => setEditing(null)} />
      </div>
    );
  }

  return (
    <div>
      <div className="mb-3 flex items-center justify-between">
        <p className="text-sm text-secondary">Connect local servers and hosted APIs. Keys stay in Windows Credential Manager.</p>
        <Button variant="primary" size="sm" onClick={() => setEditing("new")}>
          <Plus className="h-4 w-4" /> Add provider
        </Button>
      </div>
      {providers.length === 0 ? (
        <div className="rounded-xl border border-dashed border-line-strong px-4 py-10 text-center text-sm text-secondary">
          No providers yet. Add Ollama, llama.cpp, OpenAI, Anthropic, Gemini or any OpenAI-compatible server.
        </div>
      ) : (
        <ul className="divide-y divide-line rounded-xl border border-line">
          {providers.map((p) => (
            <li key={p.id} className="flex items-center gap-3 px-3 py-3">
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2">
                  <span className="truncate text-sm font-medium text-primary">{p.name}</span>
                  <span className="rounded-md border border-line px-1.5 py-0.5 text-[10px] uppercase tracking-wide text-tertiary">{KIND_BADGE[p.kind] ?? p.kind}</span>
                  {p.hasApiKey && <KeyRound className="h-3.5 w-3.5 text-tertiary" aria-label="API key stored" />}
                </div>
                <div className="truncate text-xs text-tertiary">
                  {p.baseUrl} · {p.models.length} model{p.models.length === 1 ? "" : "s"}
                </div>
              </div>
              <Switch label={`Enable ${p.name}`} checked={p.enabled} onChange={(v) => void save({ ...p, enabled: v })} />
              <Button variant="icon" size="sm" aria-label={`Edit ${p.name}`} onClick={() => setEditing(p.id)}>
                <Pencil className="h-4 w-4" />
              </Button>
              <Button variant="icon" size="sm" aria-label={`Delete ${p.name}`} onClick={() => setConfirm(p)}>
                <Trash2 className="h-4 w-4" />
              </Button>
            </li>
          ))}
        </ul>
      )}
      <ConfirmDialog
        open={!!confirm}
        title="Remove provider?"
        message={
          <>
            <strong className="text-primary">{confirm?.name}</strong> and its stored API key will be removed. Existing chats are kept.
          </>
        }
        confirmLabel="Remove"
        danger
        onConfirm={() => {
          if (confirm) void remove(confirm.id);
          setConfirm(null);
        }}
        onCancel={() => setConfirm(null)}
      />
    </div>
  );
}
