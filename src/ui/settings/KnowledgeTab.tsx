// Settings → Knowledge: knowledge bases (create, embedding model, documents with indexing progress,
// re-index, delete), temporary chat-attachment KBs, and retrieval options (excerpts per turn, reranker).

import { useEffect, useId, useMemo, useState } from "react";
import { AlertCircle, CheckCircle2, FilePlus, Loader2, Pencil, Plus, RefreshCw, RotateCcw, Square, Trash2 } from "lucide-react";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { canEmbed, listEmbeddingModels } from "../../engine/embeddings";
import { ACCEPTED_EXTENSIONS } from "../../engine/attachments";
import { secrets, type KbDocument, type KnowledgeBase } from "../../engine/ipc";
import { cn } from "../../lib/cn";
import { useKnowledge } from "../../stores/knowledge";
import { secretKeyFor, useProviders } from "../../stores/providers";
import { useSettings } from "../../stores/settings";
import { Button } from "../common/Button";
import { ConfirmDialog } from "../common/Modal";
import { Input, Row, Section, Select } from "./Field";

const DOC_EXTENSIONS = ACCEPTED_EXTENSIONS.filter((e) => !["png", "jpg", "jpeg", "gif", "webp"].includes(e));

const fmtSize = (n: number) => (n >= 1 << 20 ? `${(n / (1 << 20)).toFixed(1)} MB` : n >= 1024 ? `${Math.round(n / 1024)} KB` : `${n} B`);

/** Embedding model picker: models the provider lists as embedding models, or any id typed in. */
function EmbeddingModelInput({ providerId, value, onChange }: { providerId: string; value: string; onChange(v: string): void }) {
  const provider = useProviders((s) => s.providers.find((p) => p.id === providerId));
  const [models, setModels] = useState<string[]>([]);
  const [state, setState] = useState<"idle" | "loading" | "error">("idle");
  const listId = useId();
  const load = async () => {
    if (!provider) return;
    setState("loading");
    try {
      const key = provider.hasApiKey ? ((await secrets.get(secretKeyFor(provider.id)).catch(() => null)) ?? undefined) : undefined;
      const found = await listEmbeddingModels(provider, key);
      setModels(found);
      setState("idle");
      if (!value && found.length) onChange(found[0]);
    } catch {
      setModels([]);
      setState("error");
    }
  };
  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [providerId]);
  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-center gap-2">
        <Input
          aria-label="Embedding model"
          list={listId}
          placeholder="e.g. nomic-embed-text"
          value={value}
          onChange={(e) => onChange(e.target.value)}
          className="w-full"
        />
        <datalist id={listId}>
          {models.map((m) => (
            <option key={m} value={m} />
          ))}
        </datalist>
        <Button variant="icon" size="sm" aria-label="Refresh embedding models" onClick={() => void load()}>
          {state === "loading" ? <Loader2 className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4" />}
        </Button>
      </div>
      <span className="text-xs text-tertiary">
        {state === "error"
          ? "Couldn't list models; type the model id."
          : models.length
            ? `${models.length} embedding model${models.length === 1 ? "" : "s"} found. You can also type an id.`
            : state === "idle"
              ? "No embedding models found (Ollama: ollama pull nomic-embed-text). You can type an id."
              : "Looking for embedding models…"}
      </span>
    </div>
  );
}

function KbForm({ initial, onDone }: { initial?: KnowledgeBase; onDone(): void }) {
  const all = useProviders((s) => s.providers);
  const providers = useMemo(() => all.filter((p) => p.enabled && canEmbed(p)), [all]);
  const defaultEmbed = useSettings((s) => s.settings.knowledge.defaultEmbed);
  const [name, setName] = useState(initial?.name ?? "");
  const [providerId, setProviderId] = useState(initial?.embedProviderId ?? defaultEmbed?.providerId ?? providers[0]?.id ?? "");
  const [model, setModel] = useState(initial?.embedModel ?? (defaultEmbed?.providerId === providerId ? defaultEmbed.modelId : ""));
  const [busy, setBusy] = useState(false);
  const changesModel = !!initial && (initial.embedProviderId !== providerId || initial.embedModel !== model.trim());

  if (!providers.length) {
    return (
      <p className="rounded-xl border border-line p-4 text-sm text-secondary">
        Knowledge bases need an embedding model from an Ollama or OpenAI-compatible provider (llama.cpp, LM Studio, OpenAI…). Add one in
        Providers first.
      </p>
    );
  }
  const save = async () => {
    if (!providerId || !model.trim()) return;
    setBusy(true);
    try {
      const k = useKnowledge.getState();
      if (initial) await k.update(initial.id, name, providerId, model.trim());
      else await k.create(name, providerId, model.trim());
      onDone();
    } finally {
      setBusy(false);
    }
  };
  return (
    <form
      className="flex flex-col gap-3 rounded-xl border border-line p-4"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <label className="flex flex-col gap-1 text-sm">
        <span className="font-medium text-primary">Name</span>
        <Input aria-label="Knowledge base name" placeholder="Product docs" value={name} onChange={(e) => setName(e.target.value)} autoFocus />
      </label>
      <label className="flex flex-col gap-1 text-sm">
        <span className="font-medium text-primary">Embedding provider</span>
        <Select
          aria-label="Embedding provider"
          value={providerId}
          onChange={(e) => {
            setProviderId(e.target.value);
            setModel("");
          }}
        >
          {providers.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </Select>
      </label>
      <div className="flex flex-col gap-1 text-sm">
        <span className="font-medium text-primary">Embedding model</span>
        <EmbeddingModelInput providerId={providerId} value={model} onChange={setModel} />
      </div>
      {changesModel && initial.chunkCount > 0 && (
        <p className="text-xs text-amber-600">A different embedding model re-indexes all {initial.docCount} documents.</p>
      )}
      <div className="flex justify-end gap-2">
        <Button variant="secondary" size="sm" onClick={onDone}>
          Cancel
        </Button>
        <Button variant="primary" size="sm" type="submit" disabled={busy || !providerId || !model.trim()}>
          {initial ? "Save" : "Create"}
        </Button>
      </div>
    </form>
  );
}

function DocumentRow({ doc, kbId }: { doc: KbDocument; kbId: string }) {
  const progress = useKnowledge((s) => s.progress[doc.id]);
  const busy = useKnowledge((s) => !!s.busy[kbId]);
  const pct = progress && progress.total ? Math.round((progress.done / progress.total) * 100) : 0;
  return (
    <li className="flex items-center gap-2 py-1.5 text-sm" data-status={doc.status}>
      <span className="flex h-4 w-4 shrink-0 items-center justify-center">
        {doc.status === "ready" ? (
          <CheckCircle2 className="h-4 w-4 text-emerald-600" />
        ) : doc.status === "error" ? (
          <AlertCircle className="h-4 w-4 text-danger" />
        ) : (
          <Loader2 className={cn("h-4 w-4 text-secondary", (progress || busy) && "animate-spin")} />
        )}
      </span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-primary" title={doc.name}>
          {doc.name}
        </span>
        <span className="block text-xs text-tertiary">
          {fmtSize(doc.size)} · {doc.chunkCount} chunk{doc.chunkCount === 1 ? "" : "s"}
          {doc.status === "indexing" && (progress ? ` · embedding ${progress.done}/${progress.total} (${pct}%)` : " · waiting to embed")}
          {doc.status === "error" && doc.error && <span className="text-danger"> · {doc.error}</span>}
        </span>
        {progress && (
          <span className="mt-1 block h-1 overflow-hidden rounded-full bg-hover">
            <span className="block h-full bg-brand transition-[width]" style={{ width: `${pct}%` }} />
          </span>
        )}
      </span>
      {(doc.status === "error" || (doc.status === "indexing" && !busy)) && doc.chunkCount > 0 && (
        <Button variant="icon" size="sm" aria-label={`Resume indexing ${doc.name}`} title="Resume indexing" onClick={() => void useKnowledge.getState().resume(kbId, doc.id)}>
          <RotateCcw className="h-4 w-4" />
        </Button>
      )}
      <Button variant="icon" size="sm" aria-label={`Delete ${doc.name}`} onClick={() => void useKnowledge.getState().removeDocument(kbId, doc.id)}>
        <Trash2 className="h-4 w-4" />
      </Button>
    </li>
  );
}

function KbCard({ k }: { k: KnowledgeBase }) {
  const docs = useKnowledge((s) => s.docs[k.id]);
  const busy = useKnowledge((s) => !!s.busy[k.id]);
  const provider = useProviders((s) => s.providers.find((p) => p.id === k.embedProviderId));
  const [editing, setEditing] = useState(false);
  const [confirm, setConfirm] = useState<"delete" | "reindex" | null>(null);
  useEffect(() => {
    if (!docs) void useKnowledge.getState().loadDocs(k.id);
  }, [docs, k.id]);

  const addFiles = async () => {
    const selected = await openDialog({
      multiple: true,
      title: `Add documents to ${k.name}`,
      filters: [
        { name: "Documents", extensions: DOC_EXTENSIONS },
        { name: "All files", extensions: ["*"] },
      ],
    });
    if (!selected) return;
    const paths = (Array.isArray(selected) ? selected : [selected]).map((p) => (typeof p === "string" ? p : String(p)));
    await useKnowledge.getState().addFiles(k.id, paths);
  };

  if (editing) return <KbForm initial={k} onDone={() => setEditing(false)} />;
  const missing = k.chunkCount - k.embeddedCount;
  return (
    <div className="rounded-xl border border-line p-4" data-testid={`kb-${k.id}`}>
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1">
          <div className="truncate text-sm font-medium text-primary">{k.name}</div>
          <div className="text-xs text-tertiary">
            {k.embedModel} · {provider?.name ?? "missing provider"}
            {k.dims ? ` · ${k.dims} dims` : ""} · {k.docCount} document{k.docCount === 1 ? "" : "s"}, {k.chunkCount} chunk{k.chunkCount === 1 ? "" : "s"}
          </div>
          {!busy && missing > 0 && (
            <div className="mt-1 text-xs text-amber-600">
              {missing} chunk{missing === 1 ? " is" : "s are"} not embedded yet; search falls back to keywords for {missing === 1 ? "it" : "them"}.{" "}
              <button type="button" className="underline" onClick={() => void useKnowledge.getState().resume(k.id)}>
                Resume
              </button>
            </div>
          )}
        </div>
        {busy ? (
          <Button variant="secondary" size="sm" onClick={() => useKnowledge.getState().cancel(k.id)}>
            <Square className="h-3.5 w-3.5" /> Stop
          </Button>
        ) : null}
        <Button variant="secondary" size="sm" onClick={() => void addFiles()}>
          <FilePlus className="h-4 w-4" /> Add files
        </Button>
        <Button variant="icon" size="sm" aria-label={`Edit ${k.name}`} onClick={() => setEditing(true)}>
          <Pencil className="h-4 w-4" />
        </Button>
        <Button variant="icon" size="sm" aria-label={`Re-index ${k.name}`} title="Re-index all documents" disabled={!k.chunkCount} onClick={() => setConfirm("reindex")}>
          <RefreshCw className="h-4 w-4" />
        </Button>
        <Button variant="icon" size="sm" aria-label={`Delete ${k.name}`} onClick={() => setConfirm("delete")}>
          <Trash2 className="h-4 w-4" />
        </Button>
      </div>
      {docs && docs.length > 0 && (
        <ul className="mt-2 divide-y divide-line border-t border-line">
          {docs.map((d) => (
            <DocumentRow key={d.id} doc={d} kbId={k.id} />
          ))}
        </ul>
      )}
      {docs && docs.length === 0 && <p className="mt-2 text-xs text-tertiary">No documents yet. Add PDF, Word, Markdown, text or code files.</p>}
      <ConfirmDialog
        open={confirm !== null}
        title={confirm === "delete" ? `Delete “${k.name}”?` : `Re-index “${k.name}”?`}
        message={
          confirm === "delete"
            ? "The knowledge base and its index are deleted. Chats using it lose access to it. Your files are not touched."
            : "Every chunk is embedded again with the current embedding model."
        }
        confirmLabel={confirm === "delete" ? "Delete" : "Re-index"}
        danger={confirm === "delete"}
        onConfirm={() => {
          const what = confirm;
          setConfirm(null);
          if (what === "delete") void useKnowledge.getState().remove(k.id);
          else void useKnowledge.getState().reindex(k.id);
        }}
        onCancel={() => setConfirm(null)}
      />
    </div>
  );
}

function RetrievalSettings() {
  const knowledge = useSettings((s) => s.settings.knowledge);
  const update = useSettings((s) => s.update);
  const all = useProviders((s) => s.providers);
  const rerankProviders = useMemo(() => all.filter((p) => p.enabled && p.kind === "openai"), [all]);
  const rr = knowledge.rerank;
  const [rrModel, setRrModel] = useState(rr?.modelId ?? "");
  useEffect(() => setRrModel(rr?.modelId ?? ""), [rr?.modelId]);
  return (
    <Section title="Retrieval">
      <Row label="Excerpts per message" hint="How many retrieved chunks are given to the model with each message (they use at most 30% of the context).">
        <Input
          type="number"
          aria-label="Excerpts per message"
          min={1}
          max={20}
          value={knowledge.topK}
          onChange={(e) => {
            const n = Math.round(Number(e.target.value));
            if (n >= 1 && n <= 20) void update({ knowledge: { topK: n } });
          }}
          className="w-20"
        />
      </Row>
      <Row
        label="Reranker"
        hint="Optional llama.cpp server running a reranking model (llama-server --rerank). The best 30 hybrid matches are reranked and the top ones kept; if it fails, the hybrid ranking is used."
      >
        <div className="flex w-[220px] flex-col gap-2">
          <Select
            aria-label="Reranker provider"
            value={rr?.providerId ?? ""}
            onChange={(e) =>
              void update({ knowledge: { rerank: e.target.value ? { providerId: e.target.value, modelId: rr?.modelId ?? "" } : undefined } })
            }
          >
            <option value="">Off</option>
            {rerankProviders.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </Select>
          {rr && (
            <Input
              aria-label="Reranker model"
              placeholder="bge-reranker-v2-m3"
              value={rrModel}
              onChange={(e) => setRrModel(e.target.value)}
              onBlur={() => void update({ knowledge: { rerank: { providerId: rr.providerId, modelId: rrModel.trim() } } })}
            />
          )}
        </div>
      </Row>
    </Section>
  );
}

export function KnowledgeTab() {
  const kbs = useKnowledge((s) => s.kbs);
  const error = useKnowledge((s) => s.error);
  const [creating, setCreating] = useState(false);
  useEffect(() => {
    void useKnowledge.getState().load();
  }, []);
  const regular = kbs.filter((k) => !k.ephemeral);
  const temporary = kbs.filter((k) => k.ephemeral);

  return (
    <div>
      <Section title="Knowledge bases">
        <p className="mb-3 text-xs text-secondary">
          Index your documents locally and attach knowledge bases to chats (Knowledge button in the composer). The most relevant passages are
          added to each message, and replies cite them.
        </p>
        <div className="flex flex-col gap-3">
          {regular.map((k) => (
            <KbCard key={k.id} k={k} />
          ))}
          {creating ? (
            <KbForm onDone={() => setCreating(false)} />
          ) : (
            <div>
              <Button variant="secondary" size="sm" onClick={() => setCreating(true)}>
                <Plus className="h-4 w-4" /> New knowledge base
              </Button>
            </div>
          )}
        </div>
        {error && (
          <div className="mt-2 flex items-start justify-between gap-2 text-xs text-danger">
            <span className="selectable">{error}</span>
            <button type="button" className="underline" onClick={() => useKnowledge.getState().clearError()}>
              dismiss
            </button>
          </div>
        )}
      </Section>
      <RetrievalSettings />
      {temporary.length > 0 && (
        <Section title="Chat attachments">
          <p className="mb-2 text-xs text-secondary">Large files indexed instead of pasted. Each is deleted with its chat.</p>
          <ul className="divide-y divide-line">
            {temporary.map((k) => (
              <li key={k.id} className="flex items-center gap-2 py-1.5 text-sm">
                <span className="min-w-0 flex-1 truncate text-primary">{k.name}</span>
                <span className="text-xs text-tertiary">
                  {k.embeddedCount}/{k.chunkCount} embedded
                </span>
                <Button variant="icon" size="sm" aria-label={`Delete ${k.name}`} onClick={() => void useKnowledge.getState().remove(k.id)}>
                  <Trash2 className="h-4 w-4" />
                </Button>
              </li>
            ))}
          </ul>
        </Section>
      )}
    </div>
  );
}
