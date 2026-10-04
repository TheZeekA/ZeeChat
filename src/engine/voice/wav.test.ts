import { downmix, encodeWav, resample, STT_SAMPLE_RATE } from "./wav";

const ascii = (b: Uint8Array, off: number, n: number) => String.fromCharCode(...b.subarray(off, off + n));

describe("encodeWav", () => {
  it("writes a 16-bit mono PCM RIFF header", () => {
    const wav = encodeWav(new Float32Array([0, 1, -1, 0.5]), 16000);
    const v = new DataView(wav.buffer);
    expect(wav.length).toBe(44 + 8);
    expect(ascii(wav, 0, 4)).toBe("RIFF");
    expect(v.getUint32(4, true)).toBe(36 + 8);
    expect(ascii(wav, 8, 4)).toBe("WAVE");
    expect(ascii(wav, 12, 4)).toBe("fmt ");
    expect(v.getUint16(20, true)).toBe(1); // PCM
    expect(v.getUint16(22, true)).toBe(1); // mono
    expect(v.getUint32(24, true)).toBe(16000);
    expect(v.getUint32(28, true)).toBe(32000);
    expect(v.getUint16(32, true)).toBe(2);
    expect(v.getUint16(34, true)).toBe(16);
    expect(ascii(wav, 36, 4)).toBe("data");
    expect(v.getUint32(40, true)).toBe(8);
    expect([0, 1, 2, 3].map((i) => v.getInt16(44 + i * 2, true))).toEqual([0, 32767, -32768, 16384]);
  });

  it("clamps out-of-range samples", () => {
    const v = new DataView(encodeWav(new Float32Array([2, -3]), 8000).buffer);
    expect(v.getInt16(44, true)).toBe(32767);
    expect(v.getInt16(46, true)).toBe(-32768);
  });
});

describe("downmix / resample", () => {
  it("averages channels", () => {
    expect(Array.from(downmix([new Float32Array([1, 0]), new Float32Array([0, 0])]))).toEqual([0.5, 0]);
    expect(downmix([])).toHaveLength(0);
  });

  it("resamples 48 kHz to 16 kHz by a third, interpolating", () => {
    const src = new Float32Array(48000).map((_, i) => i / 48000);
    const out = resample(src, 48000, STT_SAMPLE_RATE);
    expect(out).toHaveLength(16000);
    expect(out[1]).toBeCloseTo(3 / 48000, 6);
    expect(resample(src, 16000, 16000)).toBe(src);
  });

  it("upsamples with linear interpolation", () => {
    expect(Array.from(resample(new Float32Array([0, 1]), 1, 2))).toEqual([0, 0.5, 1, 1]);
  });
});
