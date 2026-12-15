#!/usr/bin/env node
import { connectionCommand } from "./commands.js";
connectionCommand(process.argv.slice(2), process.env)
  .then((result) => console.log(result))
  .catch((error) => {
    console.error(error instanceof Error ? error.message : "接続設定を処理できませんでした");
    process.exitCode = 1;
  });
