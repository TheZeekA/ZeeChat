// Speech-to-text over HTTP: OpenAI-compatible `/audio/transcriptions` (speaches/faster-whisper-server,
// LocalAI, OpenAI) or whisper.cpp's native `/inference`. Both take the same multipart form.

import { readAllText, streamRequest } from "../http";
import { toAppError } from "../ipc";
import { errorMessageFrom, joinUrl } from "../providers/common";
import { serverRoot } from "../providers/openai";
import type { SttEndpointStyle, VoiceSettings } from "../types";
import { buildMultipart, bytesToBase64, type MultipartField } from "./multipart";

export type SttSettings = VoiceSettings["stt"];

/** Secret-store keys for the voice endpoints' API keys. */
export const STT_SECRET = "voice:stt";
export const TTS_SECRET = "voice:tts";

/** Voice input is offered once a transcription server is set. */
export const sttConfigured = (stt: SttSettings | undefined) => !!stt?.baseUrl.trim();

/** A URL ending in /v1 is an OpenAI-style API; a bare server root is most likely whisper.cpp's server. */
export const guessSttStyle = (baseUrl: string): SttEndpointStyle => (/\/v1\/*$/i.test(baseUrl.trim()) ? "openai" : "whispercpp");

export function transcriptionUrl(stt: SttSettings): string {
  const base = stt.baseUrl.trim();
  return stt.style === "whispercpp" ? joinUrl(serverRoot(base), "/inference") : joinUrl(base, "/audio/transcriptions");
}

export function transcriptionFields(stt: SttSettings, audio: { data: Uint8Array; mime: string; filename: string }): MultipartField[] {
  const fields: MultipartField[] = [{ name: "file", filename: audio.filename, contentType: audio.mime, data: audio.data }];
  if (stt.model.trim()) fields.push({ name: "model", value: stt.model.trim() });
  if (stt.language.trim()) fields.push({ name: "language", value: stt.language.trim() });
  fields.push({ name: "response_format", value: "json" });
  return fields;
}

/** Pulls the transcript out of a JSON (`{text}`) or plain-text reply. */
export function transcriptFrom(body: string): string {
  const t = body.trim();
  try {
    const j = JSON.parse(t) as { text?: unknown };
    if (typeof j?.text === "string") return j.text.trim();
  } catch {
    // plain text response_format
  }
  return t;
}

/** Uploads one recording and returns its transcript. Throws Error with a readable message. */
export async function transcribe(
  stt: SttSettings,
  apiKey: string | undefined,
  audio: { data: Uint8Array; mime: string; filename: string },
  signal?: AbortSignal,
): Promise<string> {
  const { body, contentType } = buildMultipart(transcriptionFields(stt, audio));
  const headers: Record<string, string> = { "Content-Type": contentType };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
  const url = transcriptionUrl(stt);
  let status: number;
  let text: string;
  try {
    const res = await streamRequest({ url, method: "POST", headers, bodyBase64: bytesToBase64(body), signal, timeoutMs: 120_000 });
    status = res.status;
    text = await readAllText(res.body);
  } catch (e) {
    const err = toAppError(e);
    if (err.kind === "cancelled") throw err;
    throw new Error(`Can't reach the transcription server at ${stt.baseUrl.trim()} (${err.message})`);
  }
  if (status < 200 || status >= 300) {
    const hint = status === 404 ? ` — check the endpoint style (${url})` : "";
    throw new Error(`Transcription failed: ${errorMessageFrom(status, text)}${hint}`);
  }
  return transcriptFrom(text);
}
