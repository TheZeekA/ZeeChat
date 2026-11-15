import { useEffect, useState } from "react";
import { ExternalLink } from "lucide-react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { secrets } from "../../engine/ipc";
import type { SearchEngine } from "../../engine/types";
import { useSettings } from "../../stores/settings";
import { Switch } from "../common/Switch";
import { Input, Row, Section, Select } from "./Field";

const ENGINES: Array<{ id: SearchEngine; label: string; keyName?: "search:brave" | "search:tavily"; keyUrl?: string }> = [
  { id: "ddg", label: "DuckDuckGo (no key needed)" },
  { id: "brave", label: "Brave Search API", keyName: "search:brave", keyUrl: "https://api-dashboard.search.brave.com/" },
  { id: "tavily", label: "Tavily", keyName: "search:tavily", keyUrl: "https://app.tavily.com/" },
  { id: "searxng", label: "SearXNG (self-hosted)" },
];

function KeyField({ name, url }: { name: "search:brave" | "search:tavily"; url?: string }) {
  const [stored, setStored] = useState(false);
  const [value, setValue] = useState("");
  const [saved, setSaved] = useState(false);
  useEffect(() => {
    void secrets.get(name).then((v) => setStored(!!v)).catch(() => {});
  }, [name]);
  const save = async () => {
    if (!value.trim()) return;
    await secrets.set(name, value.trim());
    setStored(true);
    setValue("");
    setSaved(true);
    setTimeout(() => setSaved(false), 1500);
  };
  return (
    <Row
      label="API key"
      hint={
        <span className="flex items-center gap-2">
          {stored ? "A key is stored." : "No key stored."}
          {url && (
            <button type="button" className="flex items-center gap-1 text-link" onClick={() => void openUrl(url)}>
              Get a key <ExternalLink className="h-3 w-3" />
            </button>
          )}
        </span>
      }
      htmlFor={`key-${name}`}
    >
      <div className="flex items-center gap-2">
        <Input id={`key-${name}`} type="password" autoComplete="off" value={value} onChange={(e) => setValue(e.target.value)} placeholder={stored ? "•••••••• (replace)" : "Paste key"} className="w-56" />
        <button type="button" onClick={() => void save()} className="text-xs text-primary underline disabled:opacity-40" disabled={!value.trim()}>
          {saved ? "Saved" : "Save"}
        </button>
        {stored && (
          <button
            type="button"
            className="text-xs text-secondary underline"
            onClick={() => void secrets.delete(name).then(() => setStored(false))}
          >
            Remove
          </button>
        )}
      </div>
    </Row>
  );
}

export function ToolsTab() {
  const tools = useSettings((s) => s.settings.tools);
  const update = useSettings((s) => s.update);
  const engine = ENGINES.find((e) => e.id === tools.webSearch.engine) ?? ENGINES[0];
  const [searxng, setSearxng] = useState(tools.webSearch.searxngUrl);
  useEffect(() => setSearxng(tools.webSearch.searxngUrl), [tools.webSearch.searxngUrl]);

  return (
    <div>
      <Section title="Web search">
        <Row label="Web search" hint="Lets the model search the web when it needs current information." htmlFor="tool-web">
          <Switch id="tool-web" label="Web search" checked={tools.webSearch.enabled} onChange={(v) => void update({ tools: { webSearch: { enabled: v } } })} />
        </Row>
        <Row label="Search engine" htmlFor="engine">
          <Select id="engine" value={tools.webSearch.engine} onChange={(e) => void update({ tools: { webSearch: { engine: e.target.value as SearchEngine } } })}>
            {ENGINES.map((e) => (
              <option key={e.id} value={e.id}>
                {e.label}
              </option>
            ))}
          </Select>
        </Row>
        {engine.keyName && <KeyField name={engine.keyName} url={engine.keyUrl} />}
        {engine.id === "searxng" && (
          <Row label="SearXNG URL" hint="The instance must allow JSON output (format=json)." htmlFor="searxng-url">
            <Input
              id="searxng-url"
              value={searxng}
              onChange={(e) => setSearxng(e.target.value)}
              onBlur={() => void update({ tools: { webSearch: { searxngUrl: searxng.trim() } } })}
              placeholder="http://localhost:8888"
              className="w-64"
              spellCheck={false}
            />
          </Row>
        )}
      </Section>

      <Section title="Other tools">
        <Row label="Read web pages" hint="fetch_url: the model can open a URL and read its text." htmlFor="tool-fetch">
          <Switch id="tool-fetch" label="Read web pages" checked={tools.fetchUrl.enabled} onChange={(v) => void update({ tools: { fetchUrl: { enabled: v } } })} />
        </Row>
        <Row label="Date & time" hint="get_current_datetime: the model can check your local time." htmlFor="tool-time">
          <Switch id="tool-time" label="Date & time" checked={tools.datetime.enabled} onChange={(v) => void update({ tools: { datetime: { enabled: v } } })} />
        </Row>
        <Row label="Calculator" hint="calculator: precise arithmetic without guessing." htmlFor="tool-calc">
          <Switch id="tool-calc" label="Calculator" checked={tools.calculator.enabled} onChange={(v) => void update({ tools: { calculator: { enabled: v } } })} />
        </Row>
        <Row
          label="Workspace files"
          hint="create_file, edit_file, read_file, list_files: the model can make documents, spreadsheets, slides and images in your Workspace folder."
          htmlFor="tool-workspace"
        >
          <Switch id="tool-workspace" label="Workspace files" checked={tools.workspace.enabled} onChange={(v) => void update({ tools: { workspace: { enabled: v } } })} />
        </Row>
        <Row
          label="Ask before reading existing files"
          hint="In a chat outside a project, ZeeChat asks before the model lists or reads files that are already in your Workspace. Project chats never ask."
          htmlFor="tool-workspace-ask"
        >
          <Switch
            id="tool-workspace-ask"
            label="Ask before reading existing files"
            checked={tools.workspace.askBeforeReading}
            onChange={(v) => void update({ tools: { workspace: { askBeforeReading: v } } })}
          />
        </Row>
      </Section>
      <p className="text-xs text-tertiary">These are the defaults for new chats. Tools are only sent to models that support function calling. The Tools button in the composer switches them for one chat (and can save that choice as the default).</p>
    </div>
  );
}
