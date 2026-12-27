import { describe, expect, it } from "vitest";
import { encodeQrMatrix, qrSvg } from "../src/qr.ts";

describe("QR encoder", () => {
  it("encodes short and medium URLs with valid finder, timing, and dark module geometry", () => {
    const samples = [
      "https://relay.example.com/connect?code=7K4M-9Q2P",
      "https://relay.example.com:8444/connect?pair=ABCD-EFGH",
      "osnova-deck://connect?relay=https%3A%2F%2Frelay.example.com%3A8444&code=7K4M-9Q2P",
      "https://relay.example.com/connect?code=7K4M-9Q2P&host=h_abcdef123456&name=%D0%A0%D0%B0%D0%B1%D0%BE%D1%87%D0%B8%D0%B9%20%D0%9F%D0%9A",
    ];
    for (const payload of samples) {
      const qr = encodeQrMatrix(payload);
      expect(qr.version).toBeGreaterThanOrEqual(1);
      expect(qr.version).toBeLessThanOrEqual(14);
      expect(qr.size).toBe(qr.version * 4 + 17);
      expect(qr.modules.length).toBe(qr.size * qr.size);
      const at = (x: number, y: number) => qr.modules[y * qr.size + x];
      // Top-left 7x7 finder outer border and 3x3 center
      for (let i = 0; i < 7; i++) {
        expect(at(i, 0)).toBe(true);
        expect(at(i, 6)).toBe(true);
        expect(at(0, i)).toBe(true);
        expect(at(6, i)).toBe(true);
      }
      expect(at(3, 3)).toBe(true);
      expect(at(1, 1)).toBe(false);
      // Dark module at (8, 4*version + 9)
      expect(at(8, 4 * qr.version + 9)).toBe(true);
      // Alternating timing pattern on row 6 / col 6
      for (let i = 8; i < qr.size - 8; i++) {
        expect(at(i, 6)).toBe(i % 2 === 0);
        expect(at(6, i)).toBe(i % 2 === 0);
      }
    }
  });

  it("supports version >= 7 payloads with version information blocks and renders valid SVG", () => {
    const longUrl = "https://very-long-relay-subdomain.example.org:8444/connect?code=7K4M-9Q2P&host=h_0123456789abcdef0123456789&extra=" + "x".repeat(120);
    const qr = encodeQrMatrix(longUrl);
    expect(qr.version).toBeGreaterThanOrEqual(7);
    const svg = qrSvg(longUrl, { margin: 4, label: "QR-код подключения" });
    expect(svg).toMatch(/^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" viewBox="0 0 \d+ \d+"/);
    expect(svg).toContain('aria-label="QR-код подключения"');
    expect(svg).toContain("<path d=");
  });

  it("rejects payloads exceeding maximum version 14 capacity", () => {
    expect(() => encodeQrMatrix("a".repeat(400))).toThrow(RangeError);
  });
});
