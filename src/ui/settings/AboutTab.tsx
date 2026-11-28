import { useEffect, useState } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import licence from "../../../LICENSE.txt?raw";
import { BRAND, BrandLockup } from "../common/Brand";

export const SUPPORT_EMAIL = "hello@zeeka.nz";

async function readVersion(): Promise<string> {
  try {
    const { getVersion } = await import("@tauri-apps/api/app");
    return await getVersion();
  } catch {
    return "dev";
  }
}

export function AboutTab() {
  const [version, setVersion] = useState<string | null>(null);
  useEffect(() => {
    void readVersion().then(setVersion);
  }, []);

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-col items-start gap-3">
        <BrandLockup height={44} />
        <p className="text-base text-secondary">{BRAND.tagline}</p>
        <p className="text-sm text-tertiary">{version ? `Version ${version}` : "Version …"} · Windows x64</p>
      </div>

      <p className="max-w-prose text-sm leading-relaxed text-secondary">
        ZeeChat is a native Windows chat client for your own models. Connect Ollama, llama.cpp, LM Studio or any OpenAI-compatible server,
        or bring API keys for OpenAI, Anthropic, Google Gemini, OpenRouter, Groq, Mistral, DeepSeek, xAI and Together. Every provider gets the
        same streaming Markdown chat, web search and tools, MCP servers, and image and document attachments. Chats stay in a local SQLite
        database; API keys stay in Windows Credential Manager.
      </p>

      <p className="text-sm text-secondary">© 2026 Zeeka Limited. Released under the MIT License.</p>

      <section className="flex flex-col gap-2">
        <h3 className="text-sm font-medium text-primary">Contact Support</h3>
        <p className="text-sm text-secondary">
          Questions, feedback or problems? Email{" "}
          <a
            href={`mailto:${SUPPORT_EMAIL}`}
            onClick={(e) => {
              e.preventDefault();
              void openUrl(`mailto:${SUPPORT_EMAIL}`);
            }}
            className="text-accent underline-offset-2 hover:underline"
          >
            {SUPPORT_EMAIL}
          </a>
        </p>
      </section>

      <section className="flex flex-col gap-2">
        <h3 className="text-sm font-medium text-primary">Licence Agreement</h3>
        <pre
          aria-label="Licence agreement"
          tabIndex={0}
          className="max-h-64 overflow-auto whitespace-pre-wrap selectable rounded-lg border border-line bg-elevated p-3 font-mono text-xs leading-relaxed text-secondary"
        >
          {licence}
        </pre>
      </section>
    </div>
  );
}
