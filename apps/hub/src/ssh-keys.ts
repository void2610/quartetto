// OpenSSH の鍵と証明書 (6.13, H-08)。WebCrypto の Ed25519 だけで組み立てる。
// 形式は OpenSSH PROTOCOL.certkeys / PROTOCOL.key に従う (V-21 で実地検証済み)。
const enc = new TextEncoder();
const dec = new TextDecoder();

export function sshString(bytes: Uint8Array): Uint8Array {
  const out = new Uint8Array(4 + bytes.length);
  new DataView(out.buffer).setUint32(0, bytes.length);
  out.set(bytes, 4);
  return out;
}
export function sshUint32(n: number): Uint8Array {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, n);
  return out;
}
export function sshUint64(n: number): Uint8Array {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigUint64(0, BigInt(n));
  return out;
}
export function concatBytes(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((a, p) => a + p.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}
export function base64Encode(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}
export function base64Decode(text: string): Uint8Array {
  const bin = atob(text.replace(/\s/g, ""));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** バイト列の先頭から SSH の string (uint32 長 + 本体) を1つ読む */
export function readSshString(
  buf: Uint8Array,
  offset: number,
): { bytes: Uint8Array; next: number } {
  if (offset + 4 > buf.length) throw new Error("ssh string: out of bounds");
  const len = new DataView(buf.buffer, buf.byteOffset + offset, 4).getUint32(0);
  if (offset + 4 + len > buf.length) throw new Error("ssh string: out of bounds");
  return { bytes: buf.subarray(offset + 4, offset + 4 + len), next: offset + 4 + len };
}

/** "ssh-ed25519 AAAA..." 形式の公開鍵行を読む */
export function parseOpenSshPublicKey(line: string): { raw: Uint8Array; blob: Uint8Array } {
  const parts = line.trim().split(/\s+/);
  if (parts.length < 2 || parts[0] !== "ssh-ed25519") {
    throw new Error("ssh-ed25519 の公開鍵ではありません");
  }
  const blob = base64Decode(parts[1] ?? "");
  const type = readSshString(blob, 0);
  if (dec.decode(type.bytes) !== "ssh-ed25519") throw new Error("公開鍵の形式が違います");
  const key = readSshString(blob, type.next);
  if (key.bytes.length !== 32) throw new Error("公開鍵の長さが違います");
  return { raw: new Uint8Array(key.bytes), blob };
}

export function ed25519PublicBlob(rawPub: Uint8Array): Uint8Array {
  return concatBytes(sshString(enc.encode("ssh-ed25519")), sshString(rawPub));
}

/** 鍵の指紋 (ssh-keygen と同じ SHA256 形式) */
export async function sshFingerprint(blob: Uint8Array): Promise<string> {
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", blob));
  return `SHA256:${base64Encode(hash).replace(/=+$/, "")}`;
}

const PKCS8_ED25519_PREFIX = new Uint8Array([
  0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20,
]);

async function importSeed(seed: Uint8Array): Promise<CryptoKey> {
  // 公開鍵を取り出すため extractable にする (メモリ内だけの鍵)
  return crypto.subtle.importKey(
    "pkcs8",
    concatBytes(PKCS8_ED25519_PREFIX, seed),
    "Ed25519",
    true,
    ["sign"],
  );
}

/** OpenSSH 秘密鍵 (openssh-key-v1、暗号化なし) から種と公開鍵を取り出す */
export function parseOpenSshPrivateKey(pem: string): { seed: Uint8Array; publicRaw: Uint8Array } {
  const body = pem
    .replace("-----BEGIN OPENSSH PRIVATE KEY-----", "")
    .replace("-----END OPENSSH PRIVATE KEY-----", "");
  const buf = base64Decode(body);
  const magic = "openssh-key-v1\0";
  for (let i = 0; i < magic.length; i++) {
    if (buf[i] !== magic.charCodeAt(i)) throw new Error("OpenSSH 秘密鍵の形式が違います");
  }
  let off = magic.length;
  const cipher = readSshString(buf, off);
  off = cipher.next;
  if (dec.decode(cipher.bytes) !== "none") throw new Error("暗号化された CA 鍵は扱えません");
  const kdf = readSshString(buf, off);
  off = kdf.next;
  const kdfOpts = readSshString(buf, off);
  off = kdfOpts.next;
  const nkeys = new DataView(buf.buffer, buf.byteOffset + off, 4).getUint32(0);
  off += 4;
  if (nkeys !== 1) throw new Error("CA 鍵は1つだけにしてください");
  const pub = readSshString(buf, off);
  off = pub.next;
  const privBlock = readSshString(buf, off);
  const block = privBlock.bytes;
  let boff = 8; // checkint x2
  const type = readSshString(block, boff);
  boff = type.next;
  if (dec.decode(type.bytes) !== "ssh-ed25519") throw new Error("CA 鍵は ed25519 ではありません");
  const pubInBlock = readSshString(block, boff);
  boff = pubInBlock.next;
  const priv = readSshString(block, boff);
  if (priv.bytes.length !== 64 && priv.bytes.length !== 32) {
    throw new Error("CA 鍵の長さが違います");
  }
  const seed = new Uint8Array(priv.bytes.subarray(0, 32));
  const publicRaw = new Uint8Array(pubInBlock.bytes);
  void pub;
  return { seed, publicRaw };
}

/**
 * SSH_CA_PRIVATE_KEY の中身を読む。ssh-keygen が作る OpenSSH 形式が正規 (12.1)。
 * それ以外に、種 (32バイト) の base64 も受け付ける (試験と開発用)。
 */
export async function loadCaKey(
  secret: string,
): Promise<{ key: CryptoKey; publicRaw: Uint8Array }> {
  const trimmed = secret.trim();
  if (trimmed.includes("OPENSSH PRIVATE KEY")) {
    const { seed, publicRaw } = parseOpenSshPrivateKey(trimmed);
    return { key: await importSeed(seed), publicRaw };
  }
  const seed = base64Decode(trimmed);
  if (seed.length !== 32) throw new Error("SSH_CA_PRIVATE_KEY の形式が違います");
  const key = await importSeed(seed);
  // 公開鍵は秘密鍵から作り直す (JWK の x が生の公開鍵)
  const jwk = (await crypto.subtle.exportKey("jwk", key)) as { x?: string };
  if (!jwk.x) throw new Error("CA 鍵から公開鍵を作れません");
  const publicRaw = base64Decode(jwk.x.replace(/-/g, "+").replace(/_/g, "/"));
  return { key, publicRaw };
}

export interface UserCertParams {
  caKey: CryptoKey;
  caPublicRaw: Uint8Array;
  userPublicRaw: Uint8Array;
  keyId: string;
  principals: string[];
  validAfter: number; // unix 秒
  validBefore: number; // unix 秒
  /** 8バイト。省略時は発行ごとに乱数 (FIX-14) */
  serial?: Uint8Array;
}

/** OpenSSH ユーザー証明書 (ssh-ed25519-cert-v01@openssh.com) を作って署名する */
export async function signUserCert(params: UserCertParams): Promise<string> {
  const nonce = crypto.getRandomValues(new Uint8Array(32));
  const principalsBuf = concatBytes(...params.principals.map((p) => sshString(enc.encode(p))));
  // 拡張は permit-pty だけ (FIX-14)。X11・agent・ポート転送は付けない
  const extensionsBuf = concatBytes(
    sshString(enc.encode("permit-pty")),
    sshString(new Uint8Array(0)),
  );
  const serial = params.serial ?? crypto.getRandomValues(new Uint8Array(8));
  if (serial.length !== 8) throw new Error("serial は8バイトでなければなりません");
  const toSign = concatBytes(
    sshString(enc.encode("ssh-ed25519-cert-v01@openssh.com")),
    sshString(nonce),
    sshString(params.userPublicRaw),
    serial,
    sshUint32(1), // user cert
    sshString(enc.encode(params.keyId)),
    sshString(principalsBuf),
    sshUint64(params.validAfter),
    sshUint64(params.validBefore),
    sshString(new Uint8Array(0)), // critical options
    sshString(extensionsBuf),
    sshString(new Uint8Array(0)), // reserved
    sshString(ed25519PublicBlob(params.caPublicRaw)), // signature key
  );
  const sig = new Uint8Array(await crypto.subtle.sign("Ed25519", params.caKey, toSign));
  const sigBlob = concatBytes(sshString(enc.encode("ssh-ed25519")), sshString(sig));
  const cert = concatBytes(toSign, sshString(sigBlob));
  return `ssh-ed25519-cert-v01@openssh.com ${base64Encode(cert)} quartetto-hub`;
}
