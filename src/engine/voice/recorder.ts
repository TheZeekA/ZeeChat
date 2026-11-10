// Microphone capture for voice input (getUserMedia + MediaRecorder). WebView2 records webm/opus; the
// recording is converted to 16 kHz mono WAV before upload (whisper.cpp's server needs WAV), falling
// back to the original container when the webview can't decode it.

import { recordingToWav } from "./wav";

export interface Recording {
  /** Stops recording and resolves with the captured audio. */
  stop(): Promise<Blob>;
  /** Stops recording and discards it. */
  cancel(): void;
}

/** Media access problems, worded for the composer. */
export function micErrorMessage(e: unknown): string {
  const name = e && typeof e === "object" && "name" in e ? String((e as { name: unknown }).name) : "";
  if (name === "NotAllowedError" || name === "SecurityError" || name === "PermissionDeniedError") {
    return "Microphone access was blocked. Allow it in Windows Settings → Privacy & security → Microphone (\"Let desktop apps access your microphone\").";
  }
  if (name === "NotFoundError" || name === "DevicesNotFoundError") return "No microphone found.";
  if (name === "NotReadableError" || name === "TrackStartError") return "The microphone is in use by another app or couldn't be started.";
  return `Couldn't start recording: ${e instanceof Error ? e.message : String(e)}`;
}

const PREFERRED_TYPES = ["audio/webm;codecs=opus", "audio/webm", "audio/ogg;codecs=opus", "audio/mp4"];

export function pickMimeType(isSupported: (t: string) => boolean = (t) => typeof MediaRecorder !== "undefined" && MediaRecorder.isTypeSupported(t)): string | undefined {
  return PREFERRED_TYPES.find((t) => {
    try {
      return isSupported(t);
    } catch {
      return false;
    }
  });
}

/** Asks for the microphone and starts recording. Rejects with a readable Error (see micErrorMessage). */
export async function startRecording(): Promise<Recording> {
  if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") {
    throw new Error("Audio recording isn't available in this webview.");
  }
  let stream: MediaStream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true } });
  } catch (e) {
    throw new Error(micErrorMessage(e));
  }
  const mimeType = pickMimeType();
  const chunks: Blob[] = [];
  const release = () => stream.getTracks().forEach((t) => t.stop());
  let recorder: MediaRecorder;
  try {
    recorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
    recorder.ondataavailable = (e) => {
      if (e.data && e.data.size > 0) chunks.push(e.data);
    };
    recorder.start(250);
  } catch (e) {
    // Never leave the microphone open when the recorder can't start.
    release();
    throw new Error(micErrorMessage(e));
  }
  return {
    stop: () =>
      new Promise<Blob>((resolve) => {
        const finish = () => {
          release();
          resolve(new Blob(chunks, { type: recorder.mimeType || mimeType || "audio/webm" }));
        };
        if (recorder.state === "inactive") finish();
        else {
          recorder.onstop = finish;
          recorder.stop();
        }
      }),
    cancel: () => {
      recorder.onstop = release;
      if (recorder.state !== "inactive") recorder.stop();
      else release();
    },
  };
}

const extFor = (mime: string) => (mime.includes("ogg") ? "ogg" : mime.includes("mp4") ? "m4a" : "webm");

/** The upload for a recording: 16 kHz mono WAV, or the original audio when it can't be decoded here. */
export async function uploadFor(blob: Blob, convert: (b: Blob) => Promise<Uint8Array> = recordingToWav): Promise<{ data: Uint8Array; mime: string; filename: string }> {
  try {
    return { data: await convert(blob), mime: "audio/wav", filename: "speech.wav" };
  } catch {
    const mime = (blob.type || "audio/webm").split(";")[0];
    return { data: new Uint8Array(await blob.arrayBuffer()), mime, filename: `speech.${extFor(mime)}` };
  }
}
