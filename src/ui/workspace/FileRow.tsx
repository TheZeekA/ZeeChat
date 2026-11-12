import { useEffect, useRef, useState } from "react";
import { ExternalLink, File, FileCode, FileImage, FileSpreadsheet, FileText, FolderOpen, MessageSquare, MoreHorizontal, Pencil, Presentation, Trash2 } from "lucide-react";
import type { WsFile } from "../../engine/types";
import { cn } from "../../lib/cn";
import { ConfirmDialog } from "../common/Modal";
import { MenuItem, Popover } from "../common/Popover";
import { useProjects } from "../../stores/projects";
import { projectLabel } from "./projectLabel";

export interface FileRowProps {
  file: WsFile;
  highlight?: boolean;
  onOpen(file: WsFile): void;
  onReveal(file: WsFile): void;
  onRename(file: WsFile, name: string): void;
  onTrash(file: WsFile): void;
  onGoToChat(file: WsFile): void;
}

export const fmtSize = (n: number) => (n >= 1 << 20 ? `${(n / (1 << 20)).toFixed(1)} MB` : n >= 1024 ? `${Math.round(n / 1024)} KB` : `${n} B`);

export function FileTypeIcon({ format, className = "h-4 w-4" }: { format: string; className?: string }) {
  if (["xlsx", "csv"].includes(format)) return <FileSpreadsheet className={className} />;
  if (format === "pptx") return <Presentation className={className} />;
  if (["png", "svg"].includes(format)) return <FileImage className={className} />;
  if (["pdf", "docx", "md", "txt"].includes(format)) return <FileText className={className} />;
  if (format) return <FileCode className={className} />;
  return <File className={className} />;
}

export const FILE_GRID = "grid grid-cols-[28px_minmax(0,1fr)_120px_110px_80px_32px] items-center gap-3";

export function FileRow({ file, highlight, onOpen, onReveal, onRename, onTrash, onGoToChat }: FileRowProps) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [draft, setDraft] = useState(file.name);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const projects = useProjects((s) => s.items);
  const menuBtn = useRef<HTMLButtonElement>(null);
  const rowRef = useRef<HTMLLIElement>(null);

  useEffect(() => {
    if (highlight) rowRef.current?.scrollIntoView?.({ block: "center" });
  }, [highlight]);

  // Enter / Escape / blur can all fire for one edit (blur follows the input unmounting); only the first counts.
  const settled = useRef(false);
  const finishRename = (commit: boolean) => {
    if (settled.current) return;
    settled.current = true;
    setRenaming(false);
    const name = draft.trim();
    if (commit && name && name !== file.name) onRename(file, name);
  };
  const close = (fn: () => void) => () => {
    setMenuOpen(false);
    fn();
  };

  return (
    <li ref={rowRef} data-highlight={highlight ? "true" : undefined} className={cn("relative rounded-lg", highlight ? "bg-active" : "hover:bg-hover")}>
      <div className={cn(FILE_GRID, "cursor-pointer px-2.5 py-2 text-sm")} onClick={() => !renaming && onOpen(file)}>
        <span className="text-secondary">
          <FileTypeIcon format={file.format} />
        </span>
        {renaming ? (
          <input
            autoFocus
            aria-label="File name"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onClick={(e) => e.stopPropagation()}
            onBlur={() => finishRename(true)}
            onKeyDown={(e) => {
              if (e.key === "Enter") finishRename(true);
              if (e.key === "Escape") finishRename(false);
            }}
            className="selectable min-w-0 rounded-md border border-line-strong bg-main px-2 py-1 text-sm text-primary outline-none"
          />
        ) : (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onOpen(file);
            }}
            title={file.relPath} className="min-w-0 truncate text-left text-primary">
            {file.name}
            {file.extModified && <span className="ml-2 text-xs text-tertiary">edited</span>}
          </button>
        )}
        <span className="truncate text-xs text-secondary">{projectLabel(file, projects)}</span>
        <span className="text-xs text-secondary">{new Date(file.mtime).toLocaleDateString()}</span>
        <span className="text-xs text-secondary">{fmtSize(file.size)}</span>
        <button
          ref={menuBtn}
          type="button"
          aria-label={`Options for ${file.name}`}
          onClick={(e) => {
            e.stopPropagation();
            setMenuOpen(true);
          }}
          className="rounded-md p-1 text-secondary hover:text-primary"
        >
          <MoreHorizontal className="h-4 w-4" />
        </button>
      </div>
      <Popover open={menuOpen} onClose={() => setMenuOpen(false)} anchor={menuBtn.current} align="end" role="menu" ariaLabel="File options">
        <MenuItem icon={<ExternalLink />} onSelect={close(() => onOpen(file))}>
          Open
        </MenuItem>
        <MenuItem icon={<FolderOpen />} onSelect={close(() => onReveal(file))}>
          Show in Explorer
        </MenuItem>
        <MenuItem
          icon={<Pencil />}
          onSelect={close(() => {
            settled.current = false;
            setDraft(file.name);
            setRenaming(true);
          })}
        >
          Rename
        </MenuItem>
        {file.conversationId && (
          <MenuItem icon={<MessageSquare />} onSelect={close(() => onGoToChat(file))}>
            Go to chat
          </MenuItem>
        )}
        <MenuItem icon={<Trash2 />} danger onSelect={close(() => setConfirmDelete(true))}>
          Delete
        </MenuItem>
      </Popover>
      <ConfirmDialog
        open={confirmDelete}
        title="Move to Recycle Bin?"
        message={
          <>
            <strong className="text-primary">{file.name}</strong> will be moved to the Recycle Bin.
          </>
        }
        confirmLabel="Delete"
        danger
        onConfirm={() => {
          setConfirmDelete(false);
          onTrash(file);
        }}
        onCancel={() => setConfirmDelete(false)}
      />
    </li>
  );
}
