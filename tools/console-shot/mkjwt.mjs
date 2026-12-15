import { writeFileSync } from "node:fs";
import { localAccess } from "../../scripts/local-access.ts";

const { jwks, token } = localAccess();
writeFileSync(`${process.argv[2]}/jwks.json`, jwks, { mode: 0o600 });
writeFileSync(`${process.argv[2]}/jwt.txt`, token, { mode: 0o600 });
