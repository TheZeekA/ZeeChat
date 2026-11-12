import { vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";

vi.mock("../../engine/ipc", async (orig) => ({
  ...(await orig<typeof import("../../engine/ipc")>()),
  db: { importConversations: vi.fn(), listConversations: vi.fn().mockResolvedValue([]), deleteAllConversations: vi.fn() },
  fs: { appDataDir: vi.fn() },
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn(), save: vi.fn() }));
vi.mock("@tauri-apps/plugin-opener", () => ({ openPath: vi.fn() }));

import { open } from "@tauri-apps/plugin-dialog";
import { db } from "../../engine/ipc";
import { useConversations } from "../../stores/conversations";
import { useProjects } from "../../stores/projects";
import { DataTab } from "./DataTab";

beforeEach(() => {
  vi.mocked(open).mockReset();
  vi.mocked(db.importConversations).mockReset();
  useConversations.setState({ load: vi.fn().mockResolvedValue(undefined) } as never);
  useProjects.setState({ load: vi.fn().mockResolvedValue(undefined) } as never);
});

test("Import… imports the chosen export and reloads the chat list", async () => {
  vi.mocked(open).mockResolvedValue("C:\\backup\\zeechat.json");
  vi.mocked(db.importConversations).mockResolvedValue(3);
  render(<DataTab />);
  fireEvent.click(screen.getByRole("button", { name: /import/i }));
  expect(await screen.findByText("Imported 3 chats.")).toBeInTheDocument();
  expect(db.importConversations).toHaveBeenCalledWith("C:\\backup\\zeechat.json");
  expect(useConversations.getState().load).toHaveBeenCalled();
  expect(useProjects.getState().load).toHaveBeenCalled();
});

test("a failed import still reloads chats and projects", async () => {
  vi.mocked(open).mockResolvedValueOnce("C:/x.json");
  vi.mocked(db.importConversations).mockRejectedValueOnce({ kind: "io", message: "late failure" });
  render(<DataTab />);
  fireEvent.click(screen.getByRole("button", { name: /import/i }));
  expect(await screen.findByText("late failure")).toBeInTheDocument();
  expect(useConversations.getState().load).toHaveBeenCalled();
  expect(useProjects.getState().load).toHaveBeenCalled();
});

test("cancelling the file picker does nothing; a bad file shows the reason", async () => {
  vi.mocked(open).mockResolvedValueOnce(null);
  render(<DataTab />);
  fireEvent.click(screen.getByRole("button", { name: /import/i }));
  await Promise.resolve();
  expect(db.importConversations).not.toHaveBeenCalled();

  vi.mocked(open).mockResolvedValueOnce("C:\\x.json");
  vi.mocked(db.importConversations).mockRejectedValueOnce({ kind: "db", message: "This file isn't a ZeeChat chat export (oops)." });
  fireEvent.click(screen.getByRole("button", { name: /import/i }));
  expect(await screen.findByText(/isn't a ZeeChat chat export/)).toBeInTheDocument();
});
