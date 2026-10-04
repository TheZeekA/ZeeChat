// Settings → Voice: speech-to-text server for voice input, and the read-aloud engine.

import { useEffect, useState } from "react";
import { secrets } from "../../engine/ipc";
import { STT_SAMPLE_RATE, encodeWav } from "../../engine/voice/wav";
import { guessSttStyle, STT_SECRET, transcribe, transcriptionUrl, TTS_SECRET } from "../../engine/voice/stt";
import type { SttEndpointStyle, VoiceSettings } from "../../engine/types";
import type { SettingsPatch } from "../../engine/settingsDefaults";
import { useSettings } from "../../stores/settings";
import { useSpeech } from "../../stores/speech";
import { Button } from "../common/Button";
import { Switch } from "../common/Switch";
import { Input, Row, Section, Select } from "./Field";

type VoicePatch = NonNullable<SettingsPatch["voice"]>;

/** Text input committed on blur / Enter (settings persist on every update). */
function TextSetting({ id, value, onCommit, placeholder, className = "w-64" }: { id: string; value: string; onCommit(v: string): void; placeholder?: string; className?: string }) {
  const [text, setText] = useState(value);
  useEffect(() => setText(value), [value]);
  const commit = () => {
    if (text.trim() !== value) onCommit(text.trim());
  };
  return (
    <Input
      id={id}
      value={text}
      placeholder={placeholder}
      spellCheck={false}
      className={className}
      onChange={(e) => setText(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === "Enter") commit();
      }}
    />
  );
}

/** API key kept in the Windows Credential Manager; `hasApiKey` mirrors whether one is stored. */
function SecretRow({ id, secret, stored, onStoredChange }: { id: string; secret: string; stored: boolean; onStoredChange(v: boolean): void }) {
  const [value, setValue] = useState("");
  const [saved, setSaved] = useState(false);
  const save = async () => {
    if (!value.trim()) return;
    await secrets.set(secret, value.trim());
    onStoredChange(true);
    setValue("");
    setSaved(true);
    setTimeout(() => setSaved(false), 1500);
  };
  return (
    <Row label="API key" hint={stored ? "A key is stored." : "Optional; local servers usually need none."} htmlFor={id}>
      <div className="flex items-center gap-2">
        <Input id={id} type="password" autoComplete="off" value={value} onChange={(e) => setValue(e.target.value)} placeholder={stored ? "•••••••• (replace)" : "Paste key"} className="w-48" />
        <button type="button" onClick={() => void save()} className="text-xs text-primary underline disabled:opacity-40" disabled={!value.trim()}>
          {saved ? "Saved" : "Save"}
        </button>
        {stored && (
          <button type="button" className="text-xs text-secondary underline" onClick={() => void secrets.delete(secret).then(() => onStoredChange(false))}>
            Remove
          </button>
        )}
      </div>
    </Row>
  );
}

function useSystemVoices(): SpeechSynthesisVoice[] {
  const [voices, setVoices] = useState<SpeechSynthesisVoice[]>(() => (typeof speechSynthesis !== "undefined" ? speechSynthesis.getVoices() : []));
  useEffect(() => {
    if (typeof speechSynthesis === "undefined") return;
    const update = () => setVoices(speechSynthesis.getVoices());
    update();
    speechSynthesis.addEventListener?.("voiceschanged", update);
    return () => speechSynthesis.removeEventListener?.("voiceschanged", update);
  }, []);
  return voices;
}

const SILENCE_WAV = () => ({ data: encodeWav(new Float32Array(STT_SAMPLE_RATE), STT_SAMPLE_RATE), mime: "audio/wav", filename: "test.wav" });

export function VoiceTab() {
  const voice = useSettings((s) => s.settings.voice);
  const update = useSettings((s) => s.update);
  const set = (patch: VoicePatch) => void update({ voice: patch });
  const voices = useSystemVoices();
  const speaking = useSpeech((s) => s.speakingId === "voice-test");
  const speechError = useSpeech((s) => (s.error?.id === "voice-test" ? s.error.message : undefined));
  const [sttTest, setSttTest] = useState<{ ok: boolean; message: string } | "running" | null>(null);

  const testStt = async () => {
    setSttTest("running");
    try {
      const key = voice.stt.hasApiKey ? ((await secrets.get(STT_SECRET).catch(() => null)) ?? undefined) : undefined;
      const text = await transcribe(voice.stt, key, SILENCE_WAV());
      setSttTest({ ok: true, message: `Connected to ${transcriptionUrl(voice.stt)}${text ? ` (heard: "${text.slice(0, 60)}")` : ""}.` });
    } catch (e) {
      setSttTest({ ok: false, message: e instanceof Error ? e.message : String(e) });
    }
  };

  const tts = voice.tts;
  return (
    <div>
      <Section title="Voice input">
        <p className="pb-2 text-xs text-secondary">
          Adds a microphone button to the composer. Recordings are sent as 16 kHz WAV to a Whisper server: whisper.cpp (<code>whisper-server</code>,
          e.g. <code>http://localhost:8080</code>), speaches / faster-whisper-server (<code>http://localhost:8000/v1</code>), LocalAI or OpenAI
          (<code>https://api.openai.com/v1</code>).
        </p>
        <Row label="Server URL" hint="Leave empty to turn voice input off." htmlFor="stt-url">
          <TextSetting
            id="stt-url"
            value={voice.stt.baseUrl}
            placeholder="http://localhost:8080"
            onCommit={(v) => set({ stt: v ? { baseUrl: v, style: guessSttStyle(v) } : { baseUrl: v } })}
          />
        </Row>
        <Row label="Endpoint style" hint={voice.stt.baseUrl ? `Requests go to ${transcriptionUrl(voice.stt)}` : undefined} htmlFor="stt-style">
          <Select id="stt-style" value={voice.stt.style} onChange={(e) => set({ stt: { style: e.target.value as SttEndpointStyle } })}>
            <option value="openai">OpenAI /audio/transcriptions</option>
            <option value="whispercpp">whisper.cpp /inference</option>
          </Select>
        </Row>
        <SecretRow id="stt-key" secret={STT_SECRET} stored={voice.stt.hasApiKey} onStoredChange={(v) => set({ stt: { hasApiKey: v } })} />
        <Row label="Model" hint="whisper-1 for OpenAI; the server's model id for speaches (e.g. Systran/faster-whisper-small). whisper.cpp ignores it." htmlFor="stt-model">
          <TextSetting id="stt-model" value={voice.stt.model} placeholder="whisper-1" className="w-56" onCommit={(v) => set({ stt: { model: v } })} />
        </Row>
        <Row label="Language" hint="ISO code such as en or de. Empty = detect automatically." htmlFor="stt-lang">
          <TextSetting id="stt-lang" value={voice.stt.language} placeholder="auto" className="w-24" onCommit={(v) => set({ stt: { language: v.toLowerCase() } })} />
        </Row>
        <div className="flex items-center gap-3 py-3">
          <Button variant="secondary" size="sm" disabled={!voice.stt.baseUrl.trim() || sttTest === "running"} onClick={() => void testStt()}>
            {sttTest === "running" ? "Testing…" : "Test connection"}
          </Button>
          {sttTest && sttTest !== "running" && <span className={sttTest.ok ? "text-xs text-secondary" : "text-xs text-danger"}>{sttTest.message}</span>}
        </div>
      </Section>

      <Section title="Read aloud">
        <Row label="Voice engine" hint="System voices work offline (Windows speech). An endpoint gives you Kokoro, Piper or OpenAI voices." htmlFor="tts-engine">
          <Select id="tts-engine" value={tts.engine} onChange={(e) => set({ tts: { engine: e.target.value as VoiceSettings["tts"]["engine"] } })}>
            <option value="system">System voices</option>
            <option value="endpoint">OpenAI-compatible endpoint</option>
          </Select>
        </Row>
        {tts.engine === "system" ? (
          <Row label="Voice" htmlFor="tts-voice">
            <Select id="tts-voice" className="max-w-64" value={tts.systemVoice ?? ""} onChange={(e) => set({ tts: { systemVoice: e.target.value || undefined } })}>
              <option value="">System default</option>
              {voices.map((v) => (
                <option key={v.voiceURI} value={v.voiceURI}>
                  {v.name} ({v.lang})
                </option>
              ))}
            </Select>
          </Row>
        ) : (
          <>
            <Row label="Server URL" hint="Base URL of an /audio/speech API, e.g. Kokoro-FastAPI http://localhost:8880/v1." htmlFor="tts-url">
              <TextSetting id="tts-url" value={tts.baseUrl} placeholder="http://localhost:8880/v1" onCommit={(v) => set({ tts: { baseUrl: v } })} />
            </Row>
            <SecretRow id="tts-key" secret={TTS_SECRET} stored={tts.hasApiKey} onStoredChange={(v) => set({ tts: { hasApiKey: v } })} />
            <Row label="Model" htmlFor="tts-model">
              <TextSetting id="tts-model" value={tts.model} placeholder="kokoro" className="w-40" onCommit={(v) => set({ tts: { model: v } })} />
            </Row>
            <Row label="Voice" hint="Kokoro: af_heart, af_bella, bm_george… OpenAI: alloy, nova…" htmlFor="tts-endpoint-voice">
              <TextSetting id="tts-endpoint-voice" value={tts.voice} placeholder="af_heart" className="w-40" onCommit={(v) => set({ tts: { voice: v } })} />
            </Row>
            <Row label="Audio format" htmlFor="tts-format">
              <Select id="tts-format" value={tts.format} onChange={(e) => set({ tts: { format: e.target.value as VoiceSettings["tts"]["format"] } })}>
                <option value="mp3">MP3</option>
                <option value="wav">WAV</option>
                <option value="opus">Opus</option>
              </Select>
            </Row>
          </>
        )}
        <Row label="Speed" hint={`${tts.rate.toFixed(2)}×`} htmlFor="tts-rate">
          <input
            id="tts-rate"
            type="range"
            min={0.5}
            max={2}
            step={0.05}
            value={tts.rate}
            onChange={(e) => set({ tts: { rate: Number(e.target.value) } })}
            className="w-40 accent-[var(--color-brand,currentColor)]"
          />
        </Row>
        <Row label="Auto-read replies" hint="Read each reply aloud when it finishes." htmlFor="tts-auto">
          <Switch id="tts-auto" label="Auto-read replies" checked={voice.autoRead} onChange={(v) => set({ autoRead: v })} />
        </Row>
        <div className="flex items-center gap-3 py-3">
          <Button
            variant="secondary"
            size="sm"
            disabled={tts.engine === "endpoint" && !tts.baseUrl.trim()}
            onClick={() => {
              const s = useSpeech.getState();
              if (speaking) s.stop();
              else void s.speak("voice-test", "This is how replies will sound when they are read aloud.");
            }}
          >
            {speaking ? "Stop" : "Test voice"}
          </Button>
          {speechError && <span className="text-xs text-danger">{speechError}</span>}
        </div>
      </Section>
    </div>
  );
}
