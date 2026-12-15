import { readFileSync } from "node:fs";
import { hubGet, hubPost } from "../src/hub-client.js";
import { connect } from "./connection.js";

async function main() {
  const [op, key, ...rest] = process.argv.slice(2);
  const { url, request } = await connect("QT_REQUEST_TOKEN_FILE");
  if (op === "submit" && key === undefined)
    return hubPost(request, url, "/v1/starts", JSON.parse(readFileSync(0, "utf8")));
  if (op === "status" && key && /^[a-zA-Z0-9_-]{1,96}$/.test(key) && !rest.length)
    return hubGet(request, url, `/v1/starts/${key}`);
  throw new Error("使い方: qt:request submit < request.json または qt:request status <依頼ID>");
}
main()
  .then((result) => console.log(JSON.stringify(result)))
  .catch((err) => {
    console.error(String(err));
    process.exitCode = 1;
  });
