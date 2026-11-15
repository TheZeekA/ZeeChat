import { useState } from "react";
import { Calculator, ChevronDown, ChevronRight, Clock, FilePen, FilePlus, FileText, FolderOpen, Globe, Loader2, Lock, Search, Wrench, AlertCircle, Check } from "lucide-react";
import type { Part } from "../../engine/types";
import { cn } from "../../lib/cn";
import { mcpToolLabel } from "../../engine/tools/mcp";
import { useSettings } from "../../stores/settings";

type ToolCallPart = Extract<Part, { type: "tool_call" }>;

function hostOf(url: unknown): string {
  try {
    return new URL(String(url)).hostname.replace(/^www\./, "");
  } catch {
    return String(url ?? "");
  }
}

function describe(p: ToolCallPart, mcpLabel: string | null): { icon: React.ReactNode; label: string } {
  const running = p.status === "running" || p.status === "pending";
  if (p.status === "waiting") return { icon: <Lock />, label: "Waiting for your OK to look at your files" };
  // Not run: it repeated a lookup the model had already made in this turn.
  if (p.status === "skipped") {
    if (p.name === "web_search") return { icon: <Search />, label: `Skipped a repeated search for “${String(p.args.query ?? "")}”` };
    if (p.name === "fetch_url") return { icon: <Globe />, label: `Skipped re-reading ${hostOf(p.args.url)}` };
    return { icon: <Wrench />, label: `Skipped a repeated ${mcpLabel ?? p.name} call` };
  }
  if (mcpLabel) return { icon: <Wrench />, label: `${running ? "Running" : "Ran"} ${mcpLabel}` };
  switch (p.name) {
    case "web_search":
      return { icon: <Search />, label: `${running ? "Searching" : "Searched"} the web for “${String(p.args.query ?? "")}”` };
    case "fetch_url":
      return { icon: <Globe />, label: `${running ? "Reading" : "Read"} ${hostOf(p.args.url)}` };
    case "calculator":
      return { icon: <Calculator />, label: `${running ? "Calculating" : "Calculated"} ${String(p.args.expression ?? "")}` };
    case "get_current_datetime":
      return { icon: <Clock />, label: running ? "Checking the current time" : "Checked the current time" };
    case "create_file":
      return { icon: <FilePlus />, label: `${running ? "Creating" : "Created"} ${String(p.args.name ?? "a file")}` };
    case "edit_file":
      return { icon: <FilePen />, label: `${running ? "Editing" : "Edited"} ${String(p.args.path ?? "a file")}` };
    case "read_file":
      return { icon: <FileText />, label: `${running ? "Reading" : "Read"} ${String(p.args.path ?? "a file")}` };
    case "list_files":
      return { icon: <FolderOpen />, label: running ? "Listing files" : "Listed files" };
    default:
      return { icon: <Wrench />, label: `${running ? "Running" : "Ran"} ${p.name}` };
  }
}

export function ToolCallCard({ part }: { part: ToolCallPart }) {
  const [open, setOpen] = useState(false);
  const servers = useSettings((s) => s.settings.mcpServers);
  const { icon, label } = describe(part, mcpToolLabel(part.name, servers));
  const running = part.status === "running" || part.status === "pending";
  const error = part.status === "error";

  return (
    <div className="my-2 text-sm">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        aria-label={`${part.name} tool call`}
        className={cn(
          "flex max-w-full items-center gap-2 rounded-lg border border-line bg-elevated px-2.5 py-1.5 text-left text-secondary hover:text-primary",
          error && "border-red-400/40 text-danger",
        )}
      >
        <span className="flex h-4 w-4 shrink-0 items-center justify-center [&>svg]:h-4 [&>svg]:w-4">
          {running ? <Loader2 className="spin" /> : error ? <AlertCircle /> : icon}
        </span>
        <span className="truncate">{label}</span>
        {!running && (part.status === "done" ? <Check className="h-3.5 w-3.5 shrink-0 opacity-60" /> : null)}
        {open ? <ChevronDown className="h-3.5 w-3.5 shrink-0" /> : <ChevronRight className="h-3.5 w-3.5 shrink-0" />}
      </button>
      {open && (
        <div className="selectable mt-1.5 space-y-2 rounded-lg border border-line bg-elevated p-3 text-xs">
          <div>
            <div className="mb-1 font-semibold text-tertiary">Arguments</div>
            <pre className="whitespace-pre-wrap break-all font-mono text-secondary">{JSON.stringify(part.args, null, 2)}</pre>
          </div>
          {part.result !== undefined && (
            <div>
              <div className="mb-1 font-semibold text-tertiary">Result</div>
              <pre className={cn("max-h-64 overflow-auto whitespace-pre-wrap break-words font-mono", error ? "text-danger" : "text-secondary")}>
                {part.result}
              </pre>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
