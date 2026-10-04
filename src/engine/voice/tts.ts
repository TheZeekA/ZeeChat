// Text-to-speech through an OpenAI-compatible `/audio/speech` endpoint (Kokoro-FastAPI, LocalAI, OpenAI).

import { readAllText, streamRequest } from "../http";
import { toAppError } from "../ipc";
import { errorMessageFrom, joinUrl } from "../providers/common";
import type { VoiceSettings } from "../types";

export type TtsSettings = VoiceSettings["tts"];

export const AUDIO_MIME: Record<TtsSettings["format"], string> = { mp3: "audio/mpeg", wav: "audio/wav", opus: "audio/ogg" };

export const speechUrl = (tts: TtsSettings) => joinUrl(tts.baseUrl.trim(), "/audio/speech");

export function speechBody(tts: TtsSettings, input: string): Record<string, unknown> {
  const body: Record<string, unknown> = { model: tts.model.trim(), input, voice: tts.voice.trim(), response_format: tts.format };
  if (tts.rate && tts.rate !== 1) body.speed = Math.min(4, Math.max(0.25, tts.rate));
  return body;
}

async function readAllBytes(body: AsyncIterable<Uint8Array>): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  let n = 0;
  for await (const c of body) {
    parts.push(c);
    n += c.length;
  }
  const out = new Uint8Array(n);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

/** Synthesises one chunk of text; resolves to playable audio. */
export async function synthesize(tts: TtsSettings, apiKey: string | undefined, input: string, signal?: AbortSignal): Promise<Blob> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
  let res;
  try {
    res = await streamRequest({ url: speechUrl(tts), method: "POST", headers, body: JSON.stringify(speechBody(tts, input)), signal, timeoutMs: 120_000 });
  } catch (e) {
    const err = toAppError(e);
    if (err.kind === "cancelled") throw err;
    throw new Error(`Can't reach the speech server at ${tts.baseUrl.trim()} (${err.message})`);
  }
  if (res.status < 200 || res.status >= 300) {
    throw new Error(`Speech failed: ${errorMessageFrom(res.status, await readAllText(res.body).catch(() => ""))}`);
  }
  const bytes = await readAllBytes(res.body);
  const mime = res.headers["content-type"]?.split(";")[0] || AUDIO_MIME[tts.format];
  return new Blob([bytes as BlobPart], { type: mime });
}
