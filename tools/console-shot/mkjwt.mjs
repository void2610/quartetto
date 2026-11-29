import { createSign, generateKeyPairSync } from "node:crypto";
import { writeFileSync } from "node:fs";
const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: "jwk" }), kid: "e2e", alg: "RS256", use: "sig" };
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
const now = Math.floor(Date.now() / 1000);
const h = b64({ alg: "RS256", kid: "e2e", typ: "JWT" });
const p = b64({
  aud: ["e2e-aud"],
  iss: "https://e2e.cloudflareaccess.com",
  exp: now + 3600,
  iat: now,
  email: "e2e@example.invalid",
});
const sig = createSign("RSA-SHA256").update(`${h}.${p}`).sign(privateKey).toString("base64url");
writeFileSync(`${process.argv[2]}/jwks.json`, JSON.stringify({ keys: [jwk] }));
writeFileSync(`${process.argv[2]}/jwt.txt`, `${h}.${p}.${sig}`);
