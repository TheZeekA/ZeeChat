import { vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";

vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn().mockResolvedValue(undefined) }));
vi.mock("@tauri-apps/api/app", () => ({ getVersion: vi.fn().mockResolvedValue("0.1.0") }));

import { AboutTab } from "./AboutTab";
import { openUrl } from "@tauri-apps/plugin-opener";

test("shows the brand, version, copyright, support contact and licence agreement only", async () => {
  render(<AboutTab />);
  expect(screen.getByRole("img", { name: /zeechat/i })).toBeInTheDocument();
  expect(await screen.findByText(/version 0\.1\.0/i)).toBeInTheDocument();
  expect(screen.queryByText(/tauri/i)).not.toBeInTheDocument();
  expect(screen.queryAllByRole("button")).toHaveLength(0);
  expect(screen.queryByText(/built with/i)).not.toBeInTheDocument();
  expect(screen.getByText(/© 2026 Zeeka Limited\. All Rights Reserved\./)).toBeInTheDocument();
  fireEvent.click(screen.getByRole("link", { name: "hello@zeeka.nz" }));
  expect(openUrl).toHaveBeenCalledWith("mailto:hello@zeeka.nz");
  expect(screen.getByLabelText(/licence agreement/i)).toHaveTextContent(/ZEECHAT END USER LICENCE AGREEMENT/);
});
