import { useEffect, useState } from "react";
import { Code2, ExternalLink, FolderOpen, Globe } from "lucide-react";
import { openPath, openUrl } from "@tauri-apps/plugin-opener";
import { fs } from "../../engine/ipc";
import { Button } from "../common/Button";
import { BRAND, BrandLockup } from "../common/Brand";

export const REPO_URL = "https://github.com/TheZeekA/ZeeChat";
export const WEBSITE_URL = "https://www.zeeka.nz";

async function readVersions(): Promise<{ app: string; tauri: string }> {
  try {
    const { getVersion, getTauriVersion } = await import("@tauri-apps/api/app");
    return { app: await getVersion(), tauri: await getTauriVersion() };
  } catch {
    return { app: "dev", tauri: "" };
  }
}

export function AboutTab() {
  const [versions, setVersions] = useState<{ app: string; tauri: string } | null>(null);
  useEffect(() => {
    void readVersions().then(setVersions);
  }, []);

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-col items-start gap-3">
        <BrandLockup height={44} />
        <p className="text-base text-secondary">{BRAND.tagline}</p>
        <p className="text-sm text-tertiary">
          {versions ? `Version ${versions.app}` : "Version …"}
          {versions?.tauri ? ` · Tauri ${versions.tauri}` : ""} · Windows x64
        </p>
      </div>

      <p className="max-w-prose text-sm leading-relaxed text-secondary">
        ZeeChat is a native Windows chat client for your own models. Connect Ollama, llama.cpp, LM Studio or any OpenAI-compatible server,
        or bring API keys for OpenAI, Anthropic, Google Gemini, OpenRouter, Groq, Mistral, DeepSeek, xAI and Together. Every provider gets the
        same streaming Markdown chat, web search and tools, MCP servers, and image and document attachments. Chats stay in a local SQLite
        database; API keys stay in Windows Credential Manager.
      </p>

      <div className="flex flex-wrap gap-2">
        <Button variant="secondary" size="sm" onClick={() => void openUrl(REPO_URL)}>
          <Code2 className="h-4 w-4" /> GitHub
        </Button>
        <Button variant="secondary" size="sm" onClick={() => void openUrl(WEBSITE_URL)}>
          <Globe className="h-4 w-4" /> Official Website
        </Button>
        <Button variant="secondary" size="sm" onClick={() => void openUrl(`${REPO_URL}/releases`)}>
          <ExternalLink className="h-4 w-4" /> Releases
        </Button>
        <Button
          variant="secondary"
          size="sm"
          onClick={() =>
            void fs
              .appDataDir()
              .then((d) => openPath(d))
              .catch(() => {})
          }
        >
          <FolderOpen className="h-4 w-4" /> Data folder
        </Button>
      </div>

      <dl className="grid grid-cols-[auto_1fr] gap-x-6 gap-y-1.5 text-sm">
        <dt className="text-tertiary">Built with</dt>
        <dd className="text-secondary">Tauri 2 · Rust · React · Tailwind CSS · SQLite</dd>
        <dt className="text-tertiary">Web search</dt>
        <dd className="text-secondary">DuckDuckGo (default), Brave Search, Tavily, SearXNG</dd>
        <dt className="text-tertiary">Brand</dt>
        <dd className="text-secondary">Signal Bloom mark · Electric Scarlet {BRAND.scarlet} on Ink {BRAND.ink}</dd>
        <dt className="text-tertiary">Copyright</dt>
        <dd className="text-secondary">© 2026 Zeeka Limited. All Rights Reserved.</dd>
      </dl>
    </div>
  );
}
