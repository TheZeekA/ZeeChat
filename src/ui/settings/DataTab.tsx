import { useState } from "react";
import { Download, FolderOpen, Trash2, Upload } from "lucide-react";
import { openPath } from "@tauri-apps/plugin-opener";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { exportAll } from "../../engine/export";
import { db, fs, toAppError } from "../../engine/ipc";
import { useChat } from "../../stores/chat";
import { useConversations } from "../../stores/conversations";
import { useProjects } from "../../stores/projects";
import { Button } from "../common/Button";
import { ConfirmDialog } from "../common/Modal";
import { Row, Section } from "./Field";

export function DataTab() {
  const items = useConversations((s) => s.items);
  const [confirm, setConfirm] = useState(false);
  const [status, setStatus] = useState<string | null>(null);

  const doExport = async () => {
    try {
      const all = await db.listConversations(true);
      const path = await exportAll(all);
      setStatus(path ? `Exported ${all.length} chats to ${path}` : null);
    } catch (e) {
      setStatus(toAppError(e).message);
    }
  };

  const doImport = async () => {
    try {
      const path = await openDialog({ multiple: false, filters: [{ name: "ZeeChat export", extensions: ["json"] }] });
      if (typeof path !== "string") return;
      const n = await db.importConversations(path);
      setStatus(`Imported ${n} chat${n === 1 ? "" : "s"}.`);
    } catch (e) {
      setStatus(toAppError(e).message);
    } finally {
      // Whatever happened after the commit, show what is now in the database.
      await Promise.all([useConversations.getState().load(), useProjects.getState().load()]);
    }
  };

  const openFolder = async () => {
    try {
      await openPath(await fs.appDataDir());
    } catch (e) {
      setStatus(toAppError(e).message);
    }
  };

  const deleteAll = async () => {
    setConfirm(false);
    try {
      await db.deleteAllConversations();
      useChat.getState().newChat();
      await useConversations.getState().load();
      setStatus("All chats deleted.");
    } catch (e) {
      setStatus(toAppError(e).message);
    }
  };

  return (
    <div>
      <Section>
        <Row label="Export all chats" hint="Saves every conversation, including archived ones, as a JSON file.">
          <Button variant="secondary" size="sm" onClick={() => void doExport()}>
            <Download className="h-4 w-4" /> Export
          </Button>
        </Row>
        <Row label="Import chats" hint="Adds the chats from a ZeeChat JSON export. Existing chats are kept; a chat already here is imported as a copy.">
          <Button variant="secondary" size="sm" onClick={() => void doImport()}>
            <Upload className="h-4 w-4" /> Import…
          </Button>
        </Row>
        <Row label="Data folder" hint="Where the chat database lives.">
          <Button variant="secondary" size="sm" onClick={() => void openFolder()}>
            <FolderOpen className="h-4 w-4" /> Open folder
          </Button>
        </Row>
        <Row label="Delete all chats" hint={`Permanently removes ${items.length} chat${items.length === 1 ? "" : "s"}. Providers and settings are kept.`}>
          <Button variant="danger" size="sm" onClick={() => setConfirm(true)}>
            <Trash2 className="h-4 w-4" /> Delete all
          </Button>
        </Row>
      </Section>
      {status && <p className="selectable text-xs text-secondary">{status}</p>}
      <ConfirmDialog
        open={confirm}
        title="Delete all chats?"
        message="Every conversation and message will be deleted. This can't be undone. Export first if you want a backup."
        confirmLabel="Delete everything"
        danger
        onConfirm={() => void deleteAll()}
        onCancel={() => setConfirm(false)}
      />
    </div>
  );
}
