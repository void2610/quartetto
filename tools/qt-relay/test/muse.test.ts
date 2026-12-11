import { existsSync, mkdirSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  CERT_RENEW_MARGIN_MS,
  MuseUsageError,
  buildMuseSshConfig,
  ensureMaster,
  musePaths,
  needsRenewal,
  prepareHost,
  resolveMuseConfig,
} from "../src/muse.js";

describe("resolveMuseConfig", () => {
  it("QT_MUSE_KEY が無ければ使い方の誤り", () => {
    expect(() => resolveMuseConfig({}, "https://hub")).toThrow(MuseUsageError);
  });

  it("Hub の URL は環境変数を優先し、無ければ焼き込まれた値を使う", () => {
    expect(resolveMuseConfig({ QT_MUSE_KEY: "k" }, "https://hub/")).toEqual({
      hubUrl: "https://hub",
      key: "k",
    });
    expect(
      resolveMuseConfig({ QT_MUSE_KEY: "k", QT_HUB_URL: "http://local:8787" }, "https://hub"),
    ).toEqual({ hubUrl: "http://local:8787", key: "k" });
  });

  it("焼き込まれていない (置き場所のまま) なら QT_HUB_URL が要る", () => {
    expect(() => resolveMuseConfig({ QT_MUSE_KEY: "k" }, "__PLACEHOLDER__")).toThrow(
      MuseUsageError,
    );
  });
});

describe("needsRenewal", () => {
  const now = Date.parse("2026-12-02T00:00:00Z");
  it("期限の残りが余裕を切ったら取り直す", () => {
    expect(needsRenewal(undefined, now)).toBe(true);
    expect(needsRenewal("壊れた値", now)).toBe(true);
    expect(needsRenewal(new Date(now + CERT_RENEW_MARGIN_MS - 1).toISOString(), now)).toBe(true);
    expect(needsRenewal(new Date(now + CERT_RENEW_MARGIN_MS + 60_000).toISOString(), now)).toBe(
      false,
    );
  });
});

describe("buildMuseSshConfig", () => {
  it("既存の鍵・エージェント・known_hosts を使わず、中継を ProxyCommand にする", () => {
    const paths = musePaths("/home/muse user");
    const text = buildMuseSshConfig(
      [{ host: "mac-b", user: "user", host_key: "ssh-ed25519 AAAA" }],
      paths,
      ["/usr/bin/node", "/tmp/qt-muse-ssh.cjs", "proxy", "--hub", "https://hub"],
    );
    expect(text).toContain("Host mac-b\n");
    expect(text).toContain('IdentityFile "/home/muse user/.ssh/quartetto/muse_ed25519"');
    expect(text).toContain(
      'CertificateFile "/home/muse user/.ssh/quartetto/muse_ed25519-mac-b-cert.pub"',
    );
    expect(text).toContain("IdentitiesOnly yes");
    expect(text).toContain("IdentityAgent none");
    expect(text).toContain("GlobalKnownHostsFile /dev/null");
    expect(text).toContain("StrictHostKeyChecking yes");
    expect(text).toContain(
      'ProxyCommand "/usr/bin/node" "/tmp/qt-muse-ssh.cjs" "proxy" "--hub" "https://hub" %h',
    );
    expect(text).toContain("ControlMaster no\n");
    expect(text).toContain('ControlPath "/home/muse user/.ssh/quartetto/cm-%C"');
    expect(text).toContain("ServerAliveInterval 30\n");
    expect(text).toContain("ServerAliveCountMax 3\n");
  });
});

describe("ensureMaster", () => {
  let home = "";
  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "qt-muse-ssh-"));
  });
  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  it("親が生きていれば張らない", () => {
    const paths = musePaths(home);
    mkdirSync(paths.dir, { recursive: true });
    const calls: string[][] = [];
    const ok = ensureMaster(paths, "mac-b", (_cmd, args) => {
      calls.push(args);
      return { status: 0 };
    });
    expect(ok).toBe(true);
    expect(calls).toEqual([["-F", paths.configPath, "-O", "check", "mac-b"]]);
  });

  it("親が無ければ、標準入出力を捨てて -f -N の親を張り、ロックを残さない", () => {
    const paths = musePaths(home);
    mkdirSync(paths.dir, { recursive: true });
    const calls: { args: string[]; stdio: string }[] = [];
    const ok = ensureMaster(paths, "mac-b", (_cmd, args, options) => {
      calls.push({ args, stdio: options.stdio });
      return { status: args.includes("check") ? 255 : 0 };
    });
    expect(ok).toBe(true);
    expect(calls[1]?.args).toEqual([
      "-F",
      paths.configPath,
      "-f",
      "-N",
      "-o",
      "ControlMaster=yes",
      "-o",
      "ControlPersist=5m",
      "mac-b",
    ]);
    expect(calls.every((c) => c.stdio === "ignore")).toBe(true);
    expect(existsSync(join(paths.dir, "cm.lock"))).toBe(false);
  });

  it("古いロックは外して進む", () => {
    const paths = musePaths(home);
    mkdirSync(join(paths.dir, "cm.lock"), { recursive: true });
    let t = Date.now() + 120_000;
    const ok = ensureMaster(
      paths,
      "mac-b",
      () => ({ status: 0 }),
      () => t++,
    );
    expect(ok).toBe(true);
    expect(existsSync(join(paths.dir, "cm.lock"))).toBe(false);
  });
});

describe("prepareHost", () => {
  let home = "";
  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "qt-muse-ssh-"));
  });
  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  function fakeHub(validBefore: string) {
    const calls: string[] = [];
    const fetchFn = (async (url: string | URL | Request, init?: RequestInit) => {
      const path = new URL(String(url)).pathname;
      calls.push(path);
      expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer qtm_test");
      if (path === "/v1/muse/hosts") {
        return Response.json({
          items: [
            { host: "mac-a", user: "user", host_key: "ssh-ed25519 AAAAm1" },
            { host: "mac-b", user: "user", host_key: "ssh-ed25519 AAAAm5" },
          ],
        });
      }
      if (path === "/v1/ssh/cert") {
        const body = JSON.parse(String(init?.body)) as { public_key: string; host: string };
        expect(body.public_key).toMatch(/^ssh-ed25519 /);
        return Response.json({ certificate: `cert-for-${body.host}`, valid_before: validBefore });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;
    return { calls, fetchFn };
  }

  it("証明書を取り、取った host だけを config と known_hosts に書き、期限まで取り直さない", async () => {
    const now = Date.parse("2026-12-02T00:00:00Z");
    const hub = fakeHub(new Date(now + 3600_000).toISOString());
    const paths = musePaths(home);
    const deps = {
      fetchFn: hub.fetchFn,
      paths,
      config: { hubUrl: "https://hub", key: "qtm_test" },
      selfArgv: ["/usr/bin/node", "/tmp/tool.cjs"],
      now: () => now,
    };
    await prepareHost(deps, "mac-b");
    expect(await readFile(paths.certPath("mac-b"), "utf8")).toBe("cert-for-mac-b\n");
    const config = await readFile(paths.configPath, "utf8");
    expect(config).toContain("Host mac-b\n");
    expect(config).not.toContain("Host mac-a\n");
    expect(await readFile(paths.knownHostsPath, "utf8")).toBe("mac-b ssh-ed25519 AAAAm5\n");

    await prepareHost(deps, "mac-b");
    expect(hub.calls.filter((p) => p === "/v1/ssh/cert")).toHaveLength(1);

    await prepareHost({ ...deps, now: () => now + 3600_000 - CERT_RENEW_MARGIN_MS + 1 }, "mac-b");
    expect(hub.calls.filter((p) => p === "/v1/ssh/cert")).toHaveLength(2);
  });

  it("鍵に許されていない host は使い方の誤り", async () => {
    const hub = fakeHub(new Date().toISOString());
    await expect(
      prepareHost(
        {
          fetchFn: hub.fetchFn,
          paths: musePaths(home),
          config: { hubUrl: "https://hub", key: "qtm_test" },
          selfArgv: [],
        },
        "m9",
      ),
    ).rejects.toThrow(MuseUsageError);
  });
});
