import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { parseTlsClientHello } from "../src/tls.ts";

function buildSyntheticClientHello(options: { sni?: string; alpn?: string[] }): Buffer {
  const extParts: Buffer[] = [];

  // GREASE extension 0x0a0a (must be ignored by JA4)
  extParts.push(Buffer.from([0x0a, 0x0a, 0x00, 0x00]));

  if (options.sni) {
    const hostBytes = Buffer.from(options.sni, "ascii");
    const entry = Buffer.alloc(3 + hostBytes.length);
    entry[0] = 0x00;
    entry.writeUInt16BE(hostBytes.length, 1);
    hostBytes.copy(entry, 3);
    const body = Buffer.alloc(2 + entry.length);
    body.writeUInt16BE(entry.length, 0);
    entry.copy(body, 2);
    const ext = Buffer.alloc(4 + body.length);
    ext.writeUInt16BE(0x0000, 0);
    ext.writeUInt16BE(body.length, 2);
    body.copy(ext, 4);
    extParts.push(ext);
  }

  // Supported versions: GREASE 0x1a1a + TLS 1.3 (0x0304) + TLS 1.2 (0x0303)
  extParts.push(Buffer.from([0x00, 0x2b, 0x00, 0x07, 0x06, 0x1a, 0x1a, 0x03, 0x04, 0x03, 0x03]));

  // Supported groups: GREASE 0x2a2a + x25519 (0x001d) + secp256r1 (0x0017)
  extParts.push(Buffer.from([0x00, 0x0a, 0x00, 0x08, 0x00, 0x06, 0x2a, 0x2a, 0x00, 0x1d, 0x00, 0x17]));

  // Signature algorithms: ecdsa_secp256r1_sha256 (0x0403) + rsa_pss_rsae_sha256 (0x0804)
  extParts.push(Buffer.from([0x00, 0x0d, 0x00, 0x06, 0x00, 0x04, 0x04, 0x03, 0x08, 0x04]));

  if (options.alpn && options.alpn.length > 0) {
    const protos = Buffer.concat(
      options.alpn.map((p) => Buffer.concat([Buffer.from([p.length]), Buffer.from(p, "ascii")])),
    );
    const body = Buffer.alloc(2 + protos.length);
    body.writeUInt16BE(protos.length, 0);
    protos.copy(body, 2);
    const ext = Buffer.alloc(4 + body.length);
    ext.writeUInt16BE(0x0010, 0);
    ext.writeUInt16BE(body.length, 2);
    body.copy(ext, 4);
    extParts.push(ext);
  }

  const allExts = Buffer.concat(extParts);
  const extBlock = Buffer.alloc(2 + allExts.length);
  extBlock.writeUInt16BE(allExts.length, 0);
  allExts.copy(extBlock, 2);

  // Ciphers: GREASE 0x4a4a + TLS_AES_128_GCM_SHA256 (0x1301) + TLS_AES_256_GCM_SHA384 (0x1302)
  const ciphers = Buffer.from([0x00, 0x06, 0x4a, 0x4a, 0x13, 0x01, 0x13, 0x02]);
  const clientHelloBody = Buffer.concat([
    Buffer.from([0x03, 0x03]), // legacy TLS 1.2
    Buffer.alloc(32, 0x11), // random
    Buffer.from([0x00]), // session id len = 0
    ciphers,
    Buffer.from([0x01, 0x00]), // compression methods
    extBlock,
  ]);

  const handshake = Buffer.alloc(4 + clientHelloBody.length);
  handshake[0] = 0x01; // ClientHello
  handshake[1] = (clientHelloBody.length >> 16) & 0xff;
  handshake[2] = (clientHelloBody.length >> 8) & 0xff;
  handshake[3] = clientHelloBody.length & 0xff;
  clientHelloBody.copy(handshake, 4);

  const record = Buffer.alloc(5 + handshake.length);
  record[0] = 0x16; // Handshake
  record[1] = 0x03;
  record[2] = 0x01;
  record.writeUInt16BE(handshake.length, 3);
  handshake.copy(record, 5);
  return record;
}

describe("parseTlsClientHello", () => {
  test("parses TLS 1.3 ClientHello, strips GREASE, and computes exact full JA4 digest", () => {
    const buf = buildSyntheticClientHello({ sni: "example.com", alpn: ["h2", "http/1.1"] });
    const parsed = parseTlsClientHello(buf);
    expect(parsed).not.toBeNull();
    expect(parsed?.protocol).toBe("TLSv1.3");
    expect(parsed?.sni).toBe("example.com");
    expect(parsed?.alpnOffered).toEqual(["h2", "http/1.1"]);
    expect(parsed?.ciphers).toEqual(["1301", "1302"]);
    expect(parsed?.supportedGroups).toEqual(["001d", "0017"]);
    expect(parsed?.signatureAlgorithms).toEqual(["0403", "0804"]);
    const expectedB = createHash("sha256").update("1301,1302").digest("hex").slice(0, 12);
    const expectedC = createHash("sha256").update("000a,000d,002b_0403,0804").digest("hex").slice(0, 12);
    expect(parsed?.ja4).toBe(`t13d0205h2_${expectedB}_${expectedC}`);
  });

  test("marks IP/absent SNI with i flag and returns null for non-TLS bytes", () => {
    const noSni = parseTlsClientHello(buildSyntheticClientHello({ alpn: ["h2"] }));
    expect(noSni?.ja4.startsWith("t13i0204h2_")).toBe(true);
    expect(parseTlsClientHello(Buffer.from("GET / HTTP/1.1\r\n\r\n"))).toBeNull();
  });

  test("rejects truncated TLS ClientHello records and extensions instead of silently dropping ALPN", () => {
    const full = buildSyntheticClientHello({ sni: "example.com", alpn: ["h2", "http/1.1"] });
    expect(parseTlsClientHello(full)?.alpnOffered).toEqual(["h2", "http/1.1"]);

    // Truncating even 1..12 bytes off the trailing ALPN extension MUST return null!
    for (const cut of [1, 4, 8, 12, 24]) {
      expect(parseTlsClientHello(full.subarray(0, full.length - cut))).toBeNull();
    }

    // Truncated inner record with lying record length matching cut buffer but overflowing handshake/extension length
    const lyingRecord = Buffer.from(full.subarray(0, full.length - 5));
    lyingRecord.writeUInt16BE(lyingRecord.length - 5, 3);
    expect(parseTlsClientHello(lyingRecord)).toBeNull();
  });
});
