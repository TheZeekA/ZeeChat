import { buildMultipart, bytesToBase64 } from "./multipart";

describe("buildMultipart", () => {
  it("lays out text and file parts with CRLFs and a closing boundary", () => {
    const { body, contentType } = buildMultipart(
      [
        { name: "file", filename: "speech.wav", contentType: "audio/wav", data: new Uint8Array([0, 255, 13, 10]) },
        { name: "model", value: "whisper-1" },
      ],
      "XYZ",
    );
    expect(contentType).toBe("multipart/form-data; boundary=XYZ");
    const head =
      '--XYZ\r\nContent-Disposition: form-data; name="file"; filename="speech.wav"\r\nContent-Type: audio/wav\r\n\r\n';
    const enc = new TextEncoder();
    const expected = new Uint8Array([
      ...enc.encode(head),
      0,
      255,
      13,
      10,
      ...enc.encode('\r\n--XYZ\r\nContent-Disposition: form-data; name="model"\r\n\r\nwhisper-1\r\n--XYZ--\r\n'),
    ]);
    expect(Array.from(body)).toEqual(Array.from(expected));
  });

  it("escapes quotes and newlines in names", () => {
    const { body } = buildMultipart([{ name: 'a"b\nc', value: "v" }], "B");
    expect(new TextDecoder().decode(body)).toContain('name="a%22b%0Ac"');
  });

  it("uses a random boundary by default", () => {
    const a = buildMultipart([{ name: "x", value: "1" }]).contentType;
    const b = buildMultipart([{ name: "x", value: "1" }]).contentType;
    expect(a).not.toBe(b);
  });
});

describe("bytesToBase64", () => {
  it("encodes binary bytes", () => {
    expect(bytesToBase64(new Uint8Array([0, 1, 255, 127]))).toBe("AAH/fw==");
  });

  it("handles inputs larger than one chunk", () => {
    const big = new Uint8Array(70000).fill(65);
    expect(atob(bytesToBase64(big))).toHaveLength(70000);
  });
});
