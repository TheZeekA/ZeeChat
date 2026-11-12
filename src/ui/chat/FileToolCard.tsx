import { useState } from "react";
import { FileCode, FileImage, FileSpreadsheet, FileText, FolderOpen, Presentation } from "lucide-react";
import type { Part } from "../../engine/types";
import { workspace } from "../../engine/workspace";
import { parseFileToolResult, type FileToolResult } from "../../engine/tools/workspaceFiles";
import { useUi } from "../../stores/ui";
import { ToolCallCard } from "./ToolCallCard";

type ToolCallPart = Extract<Part, { type: "tool_call" }>;

const CODE_EXTS = new Set(["md", "txt", "csv", "html", "json", "js", "ts", "tsx", "jsx", "css", "py", "rs", "xml", "yml", "yaml", "sh"]);

function iconFor(name: string) {
  const ext = name.split(".").pop()?.toLowerCase() ?? "";
  if (ext === "xlsx") return FileSpreadsheet;
  if (ext === "pptx") return Presentation;
  if (ext === "png" || ext === "svg") return FileImage;
  if (CODE_EXTS.has(ext)) return FileCode;
  return FileText;
}

/** The project's name for a file. Projects arrive later; then this can look it up by projectId. */
function projectName(r: FileToolResult): string | null {
  return r.project;
}

function statusLabel(r: FileToolResult): string {
  const project = projectName(r);
  switch (r.action) {
    case "created":
      return project ? `Saved to project ${project}` : "Created and saved to Workspace";
    case "updated":
      return project ? `Updated in project ${project}` : "Updated in Workspace";
    case "saved_copy":
      return "Saved as a copy — the original was edited outside ZeeChat";
  }
}

const errorText = (e: unknown) => (e instanceof Error ? e.message : e && typeof e === "object" && "message" in e ? String((e as { message: unknown }).message) : String(e));

/** A created or updated Workspace file, shown in the chat. Falls back to the tool card when the result isn't readable. */
export function FileToolCard({ part }: { part: ToolCallPart }) {
  const [problem, setProblem] = useState<string | null>(null);
  const openWorkspace = useUi((s) => s.openWorkspace);
  const result = parseFileToolResult(part.result);
  if (!result) return <ToolCallCard part={part} />;
  const Icon = iconFor(result.name);

  const open = async () => {
    setProblem(null);
    try {
      await workspace.open(result.fileId);
    } catch (e) {
      const msg = errorText(e);
      setProblem(msg.includes("no longer exists") ? "This file no longer exists" : msg);
    }
  };

  return (
    <div className="my-2 text-sm">
      <div className="flex max-w-full items-center gap-3 rounded-lg border border-line bg-elevated px-3 py-2">
        <Icon className="h-5 w-5 shrink-0 text-secondary" aria-hidden />
        <div className="min-w-0 flex-1">
          <button type="button" onClick={() => void open()} className="block max-w-full truncate text-left font-medium text-primary hover:underline">
            {result.name}
          </button>
          <div className="truncate text-xs text-tertiary">{statusLabel(result)}</div>
          {problem && (
            <div role="alert" className="text-xs text-danger">
              {problem}
            </div>
          )}
        </div>
        <button
          type="button"
          onClick={() => openWorkspace(result.fileId)}
          className="flex shrink-0 items-center gap-1.5 rounded-md px-2 py-1 text-xs text-secondary hover:bg-hover hover:text-primary"
        >
          <FolderOpen className="h-3.5 w-3.5" />
          Show in Workspace
        </button>
      </div>
    </div>
  );
}
