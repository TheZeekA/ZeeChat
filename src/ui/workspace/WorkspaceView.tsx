// The Workspace page: every file the agents made (or you put there), searchable, sortable, filterable.

import { useEffect, useMemo, useState } from "react";
import { FolderOpen, Search } from "lucide-react";
import type { WsFile } from "../../engine/types";
import { useChat } from "../../stores/chat";
import { useUi } from "../../stores/ui";
import { useWorkspace } from "../../stores/workspace";
import { Button } from "../common/Button";
import { Input, Select } from "../settings/Field";
import { FILE_GRID, FileRow } from "./FileRow";
import { useProjects } from "../../stores/projects";
import { projectKey, projectLabel } from "./projectLabel";

type SortKey = "modified" | "name" | "type";

const byName = (a: WsFile, b: WsFile) => a.name.localeCompare(b.name, undefined, { sensitivity: "base", numeric: true });
const sorters: Record<SortKey, (a: WsFile, b: WsFile) => number> = {
  modified: (a, b) => b.mtime - a.mtime,
  name: byName,
  type: (a, b) => a.format.localeCompare(b.format) || byName(a, b),
};

export function WorkspaceView() {
  const files = useWorkspace((s) => s.files);
  const projectList = useProjects((s) => s.items);
  const loading = useWorkspace((s) => s.loading);
  const highlightFileId = useUi((s) => s.highlightFileId);
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState<SortKey>("modified");
  const [project, setProject] = useState("");
  const [type, setType] = useState("");

  useEffect(() => {
    // A full rescan turns new top-level folders into projects: reload the list for the sidebar.
    void useWorkspace.getState().refresh().then(() => useProjects.getState().load());
  }, []);

  // Filter by projectId (names can repeat across a rename); show each project's current name.
  const projects = useMemo(() => {
    const byKey = new Map(files.map((f) => [projectKey(f), projectLabel(f, projectList)]));
    return [...byKey].sort((a, b) => a[1].localeCompare(b[1]));
  }, [files, projectList]);
  const types = useMemo(() => [...new Set(files.map((f) => f.format))].filter(Boolean).sort(), [files]);
  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    return files
      .filter((f) => (!q || f.name.toLowerCase().includes(q)) && (!project || projectKey(f) === project) && (!type || f.format === type))
      .sort(sorters[sort]);
  }, [files, query, sort, project, type]);

  const ws = useWorkspace.getState();
  const goToChat = (f: WsFile) => {
    if (!f.conversationId) return;
    // Opening the chat that is already active changes nothing useViewSync reacts to.
    useUi.getState().setView("chat");
    void useChat.getState().open(f.conversationId);
  };

  return (
    <div className="flex h-full flex-col overflow-hidden">
      <header className="flex flex-wrap items-center gap-3 px-6 pt-5 pb-3">
        <h1 className="text-xl font-semibold text-primary">Workspace</h1>
        <div className="relative ml-auto">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-tertiary" />
          <Input aria-label="Search files" placeholder="Search files" value={query} onChange={(e) => setQuery(e.target.value)} className="w-56 pl-8" />
        </div>
        <Button variant="secondary" onClick={() => void ws.reveal()}>
          <FolderOpen className="h-4 w-4" /> Open folder
        </Button>
      </header>
      <div className="flex flex-wrap items-center gap-2 px-6 pb-3">
        <Select aria-label="Filter by project" value={project} onChange={(e) => setProject(e.target.value)}>
          <option value="">All projects</option>
          {projects.map(([key, label]) => (
            <option key={key} value={key}>
              {label}
            </option>
          ))}
        </Select>
        <Select aria-label="Filter by type" value={type} onChange={(e) => setType(e.target.value)}>
          <option value="">All types</option>
          {types.map((t) => (
            <option key={t} value={t}>
              {t}
            </option>
          ))}
        </Select>
        <Select aria-label="Sort by" value={sort} onChange={(e) => setSort(e.target.value as SortKey)} className="ml-auto">
          <option value="modified">Sort: Modified</option>
          <option value="name">Sort: Name</option>
          <option value="type">Sort: Type</option>
        </Select>
      </div>
      {files.length === 0 ? (
        <p className="mx-auto mt-16 max-w-sm px-6 text-center text-sm text-tertiary">
          {loading ? "Loading…" : "Files your agents create will appear here. Try: “Write a one-page report on … and save it as a PDF.”"}
        </p>
      ) : (
        <div className="min-h-0 flex-1 overflow-y-auto px-4 pb-6">
          <div className={`${FILE_GRID} border-b border-line px-2.5 pb-2 text-xs font-semibold text-tertiary`}>
            <span />
            <span>Name</span>
            <span>Project</span>
            <span>Modified</span>
            <span>Size</span>
            <span />
          </div>
          {shown.length === 0 ? (
            <p className="px-2.5 py-8 text-center text-sm text-tertiary">No files match.</p>
          ) : (
            <ul className="mt-1 flex flex-col">
              {shown.map((f) => (
                <FileRow
                  key={f.id}
                  file={f}
                  highlight={f.id === highlightFileId}
                  onOpen={(x) => void ws.open(x.id)}
                  onReveal={(x) => void ws.reveal(x.id)}
                  onRename={(x, name) => void ws.rename(x.id, name)}
                  onTrash={(x) => void ws.trash(x.id)}
                  onGoToChat={goToChat}
                />
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}
