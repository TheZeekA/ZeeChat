import { vi } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";

vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn().mockResolvedValue(undefined), openPath: vi.fn() }));
vi.mock("@tauri-apps/api/app", () => ({ getVersion: vi.fn().mockResolvedValue("0.1.0"), getTauriVersion: vi.fn().mockResolvedValue("2.12.0") }));

import { AboutTab, REPO_URL } from "./AboutTab";
import { openUrl } from "@tauri-apps/plugin-opener";

test("shows the brand, version, tagline and links to the repository", async () => {
  render(<AboutTab />);
  expect(screen.getByRole("img", { name: /zeechat/i })).toBeInTheDocument();
  expect(screen.getByText(/your models\. one conversation\./i)).toBeInTheDocument();
  expect(await screen.findByText(/version 0\.1\.0/i)).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: /github/i }));
  await waitFor(() => expect(openUrl).toHaveBeenCalledWith(REPO_URL));
  fireEvent.click(screen.getByRole("button", { name: /official website/i }));
  expect(openUrl).toHaveBeenCalledWith("https://www.zeeka.nz");
  expect(screen.queryByRole("button", { name: /report an issue/i })).not.toBeInTheDocument();
  expect(screen.getByText(/© 2026 Zeeka Limited\. All Rights Reserved\./)).toBeInTheDocument();
});
