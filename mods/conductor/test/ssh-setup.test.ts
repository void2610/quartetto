import { beforeEach, describe, expect, it } from "vitest";
import type { Caps } from "../src/caps.js";
import { buildSshConfigSection, collectSshHosts, maybeSetupSsh } from "../src/ssh-setup.js";
import { state } from "../src/state.js";

const HOME = "/home/test";
const KEY_PATH = `${HOME}/.ssh/quartetto/id_ed25519`;

function fakeCaps(
  selfHost?: { relayHost: string | null; hostname: string | null },
  opts: { failHost?: string; extraExecutors?: unknown[] } = {},
) {
  const files = new Map<string, string>();
  const logs: string[] = [];
  const runs: string[][] = [];
  const posts: { url: string; body: Record<string, unknown> }[] = [];
  let keyGenCount = 0;
  const caps = {
    ...(selfHost ? { selfHost: async () => selfHost } : {}),
    fetch: async (url: string, init?: { method?: string; body?: string }) => {
      const method = init?.method ?? "GET";
      if (method === "POST") {
        posts.push({ url, body: JSON.parse(init?.body ?? "{}") as Record<string, unknown> });
      }
      let body: unknown = {};
      if (url.includes("/v1/hosts")) {
        body = {
          items: [
            {
              id: "local-mac-a",
              config: {
                ssh_host: "mac-a",
                ssh_user: "user",
                ssh_host_key: "ssh-ed25519 AAAAHOSTKEY1",
              },
            },
            // ssh_host_key が無い host は書かずに警告する (RL-07)
            { id: "local-mac-b", config: { ssh_host: "mac-b", ssh_user: "user" } },
            // ssh_user が無い台は対象外
            { id: "mac-c", config: { ssh_host: "mac-c" } },
            ...(opts.extraExecutors ?? []),
          ],
        };
      } else if (url.includes("/v1/ssh/cert")) {
        const host = JSON.parse(init?.body ?? "{}").host as string;
        if (host === opts.failHost) {
          const error = {
            error: { code: "not_found", message: `host ${host} の executor がありません` },
          };
          return { ok: false, status: 404, headers: {}, text: JSON.stringify(error) };
        }
        body = { certificate: `ssh-ed25519-cert-v01@openssh.com FAAAKE-${host}` };
      }
      return { ok: true, status: 200, headers: {}, text: JSON.stringify(body) };
    },
    processRun: async (argv: string[]) => {
      runs.push(argv);
      if (argv[0] === "printenv") return { exitCode: 0, stdout: `${HOME}\n`, stderr: "" };
      if (argv[0] === "ssh-keygen") {
        keyGenCount += 1;
        files.set(KEY_PATH, "PRIVATE");
        files.set(`${KEY_PATH}.pub`, "ssh-ed25519 AAAAUSER quartetto-conductor");
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    },
    fsExists: async (path: string) => files.has(path),
    fsRead: async (path: string) => {
      const content = files.get(path);
      if (content === undefined) throw new Error(`no such file: ${path}`);
      return content;
    },
    fsWrite: async (path: string, text: string) => {
      files.set(path, text);
    },
    uiLog: (text: string) => {
      logs.push(text);
    },
  } as unknown as Caps;
  return { caps, files, logs, runs, posts, keyGenCount: () => keyGenCount };
}

beforeEach(() => {
  state.sshSetupLastAt = null;
});

describe("collectSshHosts (RL-07)", () => {
  it("ssh_host と ssh_user を持つ executor だけを host 単位で集める", () => {
    const hosts = collectSshHosts([
      { config: { ssh_host: "mac-a", ssh_user: "user", ssh_host_key: "ssh-ed25519 AAAA" } },
      { config: { ssh_host: "mac-a", ssh_user: "user" } },
      { config: { ssh_host: "mac-b" } },
      { config: {} },
      {},
    ]);
    expect(hosts).toEqual([{ host: "mac-a", user: "user", hostKey: "ssh-ed25519 AAAA" }]);
  });

  it("URL の形の ssh_host は中継名 (ホストの部分) で集める", () => {
    const hosts = collectSshHosts([
      { config: { ssh_host: "ssh://user@win-a:2222", ssh_user: "user", ssh_host_key: "k" } },
    ]);
    expect(hosts).toEqual([{ host: "win-a", user: "user", hostKey: "k" }]);
  });
});

describe("ssh config の区画 (RL-07)", () => {
  it("Host ブロックは ProxyCommand と証明書と known_hosts 固定を含む", () => {
    const section = buildSshConfigSection([
      {
        host: "mac-a",
        user: "user",
        keyPath: KEY_PATH,
        certPath: `${KEY_PATH}-mac-a-cert.pub`,
        knownHostsPath: `${HOME}/.ssh/quartetto_known_hosts`,
      },
    ]);
    expect(section).toContain("Host mac-a");
    expect(section).toContain("ProxyCommand qt-relay connect %h");
    expect(section).toContain(`CertificateFile ${KEY_PATH}-mac-a-cert.pub`);
    expect(section).toContain("StrictHostKeyChecking yes");
  });
});

describe("中継が落ちたときの直接の道", () => {
  it("config.direct_ssh の台だけ、中継に失敗したら nc で直接つなぐ", () => {
    const hosts = collectSshHosts([
      {
        config: {
          ssh_host: "ssh://user@win-a:2222",
          ssh_user: "user",
          ssh_host_key: "k",
          direct_ssh: true,
        },
      },
      { config: { ssh_host: "ssh://user@mac-a", ssh_user: "user", ssh_host_key: "k" } },
    ]);
    const section = buildSshConfigSection(
      hosts.map((h) => ({
        ...h,
        keyPath: KEY_PATH,
        certPath: `${KEY_PATH}-${h.host}-cert.pub`,
        knownHostsPath: `${HOME}/.ssh/quartetto_known_hosts`,
      })),
    );
    const [win, mac] = section.split("Host mac-a");
    expect(win).toContain(`ProxyCommand sh -c 'qt-relay connect "$0" || exec nc "$0" "$1"' %h %p`);
    expect(mac).toContain("ProxyCommand qt-relay connect %h");
    expect(mac).not.toContain("nc ");
  });
});

describe("maybeSetupSsh (RL-07)", () => {
  it("鍵を作り、証明書を取り、config と known_hosts を書く。host key が無い host は警告して省く", async () => {
    const { caps, files, logs, runs, posts, keyGenCount } = fakeCaps();
    const now = new Date("2026-11-28T00:00:00.000Z");
    expect(await maybeSetupSsh(caps, "https://hub.example", now)).toBe(true);
    expect(keyGenCount()).toBe(1);
    expect(posts).toHaveLength(1);
    expect(posts[0]?.url).toContain("/v1/ssh/cert");
    expect(posts[0]?.body).toEqual({
      public_key: "ssh-ed25519 AAAAUSER quartetto-conductor",
      host: "mac-a",
    });
    expect(files.get(`${KEY_PATH}-mac-a-cert.pub`)).toContain("FAAAKE");
    expect(files.get(`${HOME}/.ssh/quartetto_known_hosts`)).toBe(
      "mac-a ssh-ed25519 AAAAHOSTKEY1\n",
    );
    const config = files.get(`${HOME}/.ssh/quartetto/config`) ?? "";
    // FIX-37: sops 管理の ~/.ssh/config は書かない
    expect(files.has(`${HOME}/.ssh/config`)).toBe(false);
    expect(runs).toContainEqual(["chmod", "600", `${HOME}/.ssh/quartetto/config`]);
    expect(config).toContain("Host mac-a");
    expect(config).not.toContain("Host mac-b");
    expect(logs.some((l) => l.includes("mac-b") && l.includes("ssh_host_key"))).toBe(true);
    expect(state.sshSetupLastAt).toBe(now.toISOString());
  });

  it("1台の証明書が取れなくても残りの host は書き、次の起こしで取り直す", async () => {
    const macC = {
      id: "local-mac-c",
      config: { ssh_host: "mac-c", ssh_user: "user", ssh_host_key: "ssh-ed25519 AAAAHOSTKEY3" },
    };
    const { caps, files, logs } = fakeCaps(undefined, {
      failHost: "mac-a",
      extraExecutors: [macC],
    });
    expect(await maybeSetupSsh(caps, "https://hub.example")).toBe(false);
    expect(files.has(`${KEY_PATH}-mac-a-cert.pub`)).toBe(false);
    expect(files.get(`${KEY_PATH}-mac-c-cert.pub`)).toContain("FAAAKE-mac-c");
    const config = files.get(`${HOME}/.ssh/quartetto/config`) ?? "";
    expect(config).toContain("Host mac-c");
    expect(config).not.toContain("Host mac-a");
    expect(logs.some((l) => l.includes("mac-a") && l.includes("証明書"))).toBe(true);
    expect(state.sshSetupLastAt).toBeNull();
  });

  it("FIX-32 (5): 自ホスト (mac-a) の証明書と Host は作らない", async () => {
    const { caps, files, posts } = fakeCaps({ relayHost: "mac-a", hostname: "mac-a-server" });
    expect(await maybeSetupSsh(caps, "https://hub.example")).toBe(true);
    expect(posts.filter((p) => p.url.includes("/v1/ssh/cert"))).toHaveLength(0);
    expect(files.has(`${KEY_PATH}-mac-a-cert.pub`)).toBe(false);
    expect(files.get(`${HOME}/.ssh/quartetto/config`) ?? "").not.toContain("Host mac-a");
  });

  it("50分以内は再実行しない。過ぎたら鍵は使い回す", async () => {
    const { caps, keyGenCount } = fakeCaps();
    const t0 = new Date("2026-11-28T00:00:00.000Z");
    expect(await maybeSetupSsh(caps, "https://hub.example", t0)).toBe(true);
    expect(
      await maybeSetupSsh(caps, "https://hub.example", new Date(t0.getTime() + 49 * 60_000)),
    ).toBe(false);
    expect(
      await maybeSetupSsh(caps, "https://hub.example", new Date(t0.getTime() + 51 * 60_000)),
    ).toBe(true);
    expect(keyGenCount()).toBe(1); // 鍵は既にあるので作り直さない
  });

  it("FIX-37: 区画のファイルが消えていれば、50分を待たずにすぐ書き直す", async () => {
    const { caps, files } = fakeCaps();
    const t0 = new Date("2026-11-28T00:00:00.000Z");
    expect(await maybeSetupSsh(caps, "https://hub.example", t0)).toBe(true);
    const later = new Date(t0.getTime() + 60_000);
    expect(await maybeSetupSsh(caps, "https://hub.example", later)).toBe(false);
    files.delete(`${HOME}/.ssh/quartetto/config`);
    expect(await maybeSetupSsh(caps, "https://hub.example", later)).toBe(true);
    expect(files.get(`${HOME}/.ssh/quartetto/config`)).toContain("# >>> quartetto (RL-07)");
    files.set(`${HOME}/.ssh/quartetto/config`, "Host other\n");
    expect(await maybeSetupSsh(caps, "https://hub.example", later)).toBe(true);
    expect(files.get(`${HOME}/.ssh/quartetto/config`)).toContain("# >>> quartetto (RL-07)");
  });

  it("HOME が取れなければ何もしない", async () => {
    const { caps } = fakeCaps();
    const broken = {
      ...caps,
      processRun: async () => ({ exitCode: 1, stdout: "", stderr: "" }),
    } as unknown as Caps;
    expect(await maybeSetupSsh(broken, "https://hub.example", new Date())).toBe(false);
    expect(state.sshSetupLastAt).toBeNull();
  });
});
