import { useState } from "react";
import { Loader2, Pencil, Play, Plus, Square, Trash2 } from "lucide-react";
import type { McpServerConfig } from "../../engine/types";
import { toAppError } from "../../engine/ipc";
import { loadMcpEnv, useMcp, type McpStatus } from "../../stores/mcp";
import { useSettings } from "../../stores/settings";
import { cn } from "../../lib/cn";
import { Button } from "../common/Button";
import { McpToolList, ToolCountToggle, toolCountLabel } from "../common/McpToolList";
import { Switch } from "../common/Switch";
import { Input, inputClass } from "./Field";

/** Splits a command line on whitespace, honouring double quotes. */
export function splitCommandLine(line: string): string[] {
  const out: string[] = [];
  const re = /"([^"]*)"|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(line))) out.push(m[1] ?? m[2]);
  return out;
}

function statusLabel(s: McpStatus | undefined): { text: string; className: string } {
  switch (s?.state) {
    case "running":
      return { text: `Running · ${toolCountLabel(s.tools.length)}`, className: "text-emerald-600" };
    case "starting":
      return { text: "Starting…", className: "text-secondary" };
    case "error":
      return { text: s.message, className: "text-danger" };
    default:
      return { text: "Stopped", className: "text-tertiary" };
  }
}

interface FormProps {
  initial?: McpServerConfig;
  onDone(): void;
}

/** Variable names for the edit form; stored values stay in Credential Manager and are never rendered. */
const envForDisplay = (cfg: McpServerConfig | undefined) => {
  const keys = cfg?.envKeys?.length ? cfg.envKeys : Object.keys(cfg?.env ?? {});
  return keys.length ? JSON.stringify(Object.fromEntries(keys.map((k) => [k, ""])), null, 2) : "";
};

function ServerForm({ initial, onDone }: FormProps) {
  const [name, setName] = useState(initial?.name ?? "");
  const [commandLine, setCommandLine] = useState(initial ? [initial.command, ...initial.args].join(" ") : "");
  const [env, setEnv] = useState(envForDisplay(initial));
  const [cwd, setCwd] = useState(initial?.cwd ?? "");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const mcp = useMcp();

  const save = async () => {
    const parts = splitCommandLine(commandLine.trim());
    if (!parts.length) {
      setError("Enter the command that starts the server.");
      return;
    }
    let envObj: Record<string, string> = {};
    if (env.trim()) {
      try {
        envObj = Object.fromEntries(Object.entries(JSON.parse(env) as Record<string, unknown>).map(([k, v]) => [k, String(v)]));
      } catch {
        setError("Environment must be a JSON object.");
        return;
      }
    }
    setBusy(true);
    try {
      // Blank values mean "keep the stored value" (the form only shows variable names).
      if (initial) {
        const stored = await loadMcpEnv(initial);
        for (const [k, v] of Object.entries(envObj)) {
          if (v === "" && stored[k]) envObj[k] = stored[k];
        }
      }
      const cfg = { name: name.trim() || parts[0], command: parts[0], args: parts.slice(1), env: envObj, cwd: cwd.trim() || undefined, enabled: initial?.enabled ?? true };
      if (initial) await mcp.updateServer({ ...cfg, id: initial.id });
      else await mcp.addServer(cfg);
      onDone();
    } catch (e) {
      setError(`Could not save: ${toAppError(e).message}`);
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
      <div className="flex flex-col gap-1 text-sm">
        <label htmlFor="mcp-name" className="font-medium">
          Name
        </label>
        <Input id="mcp-name" value={name} onChange={(e) => setName(e.target.value)} placeholder="Filesystem" />
      </div>
      <div className="flex flex-col gap-1 text-sm">
        <label htmlFor="mcp-cmd" className="font-medium">
          Command
        </label>
        <Input
          id="mcp-cmd"
          value={commandLine}
          onChange={(e) => setCommandLine(e.target.value)}
          placeholder="npx -y @modelcontextprotocol/server-filesystem C:\Users\me\Documents"
          spellCheck={false}
          className="font-mono text-xs"
        />
        <span className="text-xs text-tertiary">The program and its arguments, as you would type them in a terminal. Communicates over stdio.</span>
      </div>
      <details className="text-sm">
        <summary className="cursor-pointer text-secondary">Environment variables (JSON) and working directory</summary>
        <p className="mt-1 text-xs text-tertiary">
          Values are stored in Windows Credential Manager, not in ZeeChat's settings, and are not shown here. Leave a value empty to
          keep the stored one, or type a new value to replace it.
        </p>
        <textarea
          aria-label="Environment variables"
          value={env}
          onChange={(e) => setEnv(e.target.value)}
          rows={3}
          spellCheck={false}
          placeholder={'{ "API_TOKEN": "…" }'}
          className={cn(inputClass, "mt-2 h-auto w-full py-2 font-mono text-xs")}
        />
        <Input aria-label="Working directory" value={cwd} onChange={(e) => setCwd(e.target.value)} placeholder="Working directory (optional)" className="mt-2 w-full" />
      </details>
      {error && <p className="text-xs text-danger">{error}</p>}
      <div className="flex justify-end gap-2">
        <Button variant="secondary" size="sm" onClick={onDone}>
          Cancel
        </Button>
        <Button variant="primary" size="sm" type="submit" disabled={busy}>
          {busy ? <Loader2 className="spin h-4 w-4" /> : null} Save
        </Button>
      </div>
    </form>
  );
}

export function McpTab() {
  const servers = useSettings((s) => s.settings.mcpServers ?? []);
  const status = useMcp((s) => s.status);
  const mcp = useMcp();
  const [editing, setEditing] = useState<string | "new" | null>(null);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});

  return (
    <div>
      <div className="mb-3 flex items-center justify-between gap-4">
        <p className="text-sm text-secondary">
          MCP servers add tools the model can call: files, databases, browsers, APIs. Any server that speaks the Model Context Protocol over stdio works.
        </p>
        {editing === null && (
          <Button variant="primary" size="sm" onClick={() => setEditing("new")}>
            <Plus className="h-4 w-4" /> Add server
          </Button>
        )}
      </div>

      {editing === "new" && <ServerForm onDone={() => setEditing(null)} />}

      {servers.length === 0 && editing === null ? (
        <div className="rounded-xl border border-dashed border-line-strong px-4 py-10 text-center text-sm text-secondary">
          No MCP servers yet. Try <code className="rounded bg-elevated px-1">npx -y @modelcontextprotocol/server-filesystem &lt;folder&gt;</code>.
        </div>
      ) : (
        <ul className="mt-3 divide-y divide-line rounded-xl border border-line">
          {servers.map((s) => {
            const st = statusLabel(status[s.id]);
            if (editing === s.id) {
              return (
                <li key={s.id} className="p-3">
                  <ServerForm initial={s} onDone={() => setEditing(null)} />
                </li>
              );
            }
            const cur = status[s.id];
            const runningTools = cur?.state === "running" ? cur.tools : null;
            const open = !!runningTools && !!expanded[s.id];
            const listId = `mcp-tools-${s.id}`;
            return (
              <li key={s.id} className="px-3 py-3">
                <div className="flex items-center gap-3">
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-sm font-medium text-primary">{s.name}</div>
                    <div className="truncate font-mono text-xs text-tertiary">{[s.command, ...s.args].join(" ")}</div>
                    {runningTools ? (
                      <div className={cn("truncate text-xs", st.className)}>
                        Running ·{" "}
                        <ToolCountToggle
                          label={toolCountLabel(runningTools.length)}
                          open={open}
                          controls={listId}
                          onToggle={() => setExpanded((e) => ({ ...e, [s.id]: !e[s.id] }))}
                        />
                      </div>
                    ) : (
                      <div className={cn("truncate text-xs", st.className)}>{st.text}</div>
                    )}
                  </div>
                  <Switch label={`Enable ${s.name}`} checked={s.enabled} onChange={(v) => void mcp.updateServer({ ...s, enabled: v })} />
                  {status[s.id]?.state === "running" ? (
                    <Button variant="icon" size="sm" aria-label={`Stop ${s.name}`} onClick={() => void mcp.stop(s.id)}>
                      <Square className="h-4 w-4" />
                    </Button>
                  ) : (
                    <Button variant="icon" size="sm" aria-label={`Start ${s.name}`} disabled={!s.enabled || status[s.id]?.state === "starting"} onClick={() => void mcp.start(s)}>
                      {status[s.id]?.state === "starting" ? <Loader2 className="spin h-4 w-4" /> : <Play className="h-4 w-4" />}
                    </Button>
                  )}
                  <Button variant="icon" size="sm" aria-label={`Edit ${s.name}`} onClick={() => setEditing(s.id)}>
                    <Pencil className="h-4 w-4" />
                  </Button>
                  <Button variant="icon" size="sm" aria-label={`Remove ${s.name}`} onClick={() => void mcp.removeServer(s.id)}>
                    <Trash2 className="h-4 w-4" />
                  </Button>
                </div>
                {open && runningTools && <McpToolList id={listId} tools={runningTools} className="mt-2 rounded-lg bg-elevated px-3 py-2" />}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
