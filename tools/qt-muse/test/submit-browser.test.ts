import { createHash } from "node:crypto";
import { chromium } from "playwright-core";
import { expect, it, vi } from "vitest";
import { MuseDriver } from "../src/driver.js";
import { BeforeMuseSend, recoverSideChat, submitSideChat, threadUrl } from "../src/submit.js";

const goal = "QT-LEASE: lse_0123456789abcdef\nQT-TASK: tsk_0123456789abcdef\n読み取りのみ";

it("照合する URL は Muse のスレッドのみに限定して検索条件やフラグメントを落とす", () => {
  expect(threadUrl("https://muse.ai/thread/Mixed-Az9/?view=1#latest")).toBe(
    "https://muse.ai/thread/Mixed-Az9",
  );
  for (const raw of [
    "https://muse.ai/",
    "https://not-muse.ai/thread/x",
    "https://u@muse.ai/thread/x",
    "https://muse.ai/thread/x/edit",
    "http://muse.ai/thread/x",
    "https://muse.ai/thread/x%2fy",
    "https://muse.ai/thread/new",
  ])
    expect(threadUrl(raw)).toBeNull();
});

it("ブラウザを開けないときは送信前と判定する", async () => {
  const driver = new MuseDriver();
  vi.spyOn(driver, "open").mockRejectedValue(new Error("timeout"));
  await expect(driver.submit(goal)).rejects.toMatchObject({ reason: "browser_start" });
});

it.runIf(process.env.QT_MUSE_TEST_CHROME)(
  "サイドチャットを開き、実際に入力した1件だけを照合する",
  async () => {
    const browser = await chromium.launch({ executablePath: process.env.QT_MUSE_TEST_CHROME });
    try {
      const page = await browser.newPage();
      let html = "";
      await page.route("**/*", (route) =>
        route.fulfill({ contentType: "text/html", body: `<meta charset="utf-8">${html}` }),
      );
      const send = (ms = 10_000) => submitSideChat(page, goal, Date.now() + ms);
      // 画面の準備速度に依存せず、送信を試みた後の応答だけを途切れさせる。
      // URL を確認した後の再照会で失敗しても、Enter は再試行しない。
      const loseResponse = async () => {
        const wait = vi.spyOn(page, "waitForTimeout");
        try {
          await submitSideChat(page, goal, Date.now() + 10_000, () => {
            wait.mockRejectedValueOnce(new Error("connection closed"));
          });
        } finally {
          wait.mockRestore();
        }
      };
      const fixture = (action: string, before = "", draft = "") => `
    <button hidden data-testid="hatch-chat-compose">hidden</button>
    <textarea hidden aria-label="Message"></textarea>
    <button aria-label="サイドチャット" aria-expanded="false" onclick="newChat.hidden=false"></button>
    <button hidden id="newChat" onclick="start()">新しいサイドチャット</button>
    <textarea id="box" aria-label="メッセージ" hidden>${draft}</textarea>
    <script>
     let count=0;
     function start(){${before}
      setTimeout(()=>{box.hidden=false;},720);
     }
     box.onkeydown=e=>{
      if(e.key!=='Enter')return;
      e.preventDefault();
      document.title=String(++count);
      ${action}
     };
    </script>`;
      html = fixture(`const sent=document.createElement("div");
       sent.setAttribute("data-message-item","");
       sent.setAttribute("data-message-role","user");
       sent.textContent=box.value;
       document.body.appendChild(sent);
       setTimeout(()=>history.pushState({}, "", "/thread/Mixed-XYZ?x=1#tail"),400);`);
      await expect(send()).resolves.toBe("https://muse.ai/thread/Mixed-XYZ");
      expect(await page.title()).toBe("1");
      expect(await page.locator("#box").inputValue()).toBe(goal);
      html = fixture(
        `const item=document.createElement('div');
    item.setAttribute("data-message-item","");
    item.setAttribute("data-message-role","user");
    item.textContent=box.value;
    document.body.appendChild(item);`,
        'history.pushState({},"","/thread/early")',
      );
      await expect(send()).resolves.toBe("https://muse.ai/thread/early");
      expect(await page.title()).toBe("1");
      // 新しいサイドチャットを押すと /thread/new を表示し、送信後に会話の ID へ変わる画面。
      const bubble = `const item=document.createElement('div');
    item.setAttribute("data-message-item","");
    item.setAttribute("data-message-role","user");
    item.textContent=box.value;
    document.body.appendChild(item);`;
      html = fixture(
        `${bubble}setTimeout(()=>history.replaceState({},"","/thread/real-01"),1500);`,
        'history.pushState({},"","/thread/new")',
      );
      await expect(send()).resolves.toBe("https://muse.ai/thread/real-01");
      expect(await page.title()).toBe("1");
      html = fixture(bubble, 'history.pushState({},"","/thread/new")');
      await expect(send(4_000)).rejects.toThrow("muse_delivery_unconfirmed");
      expect(await page.title()).toBe("1");
      html = fixture("", 'history.pushState({},"","/thread/unconfirmed")');
      await expect(loseResponse()).rejects.toThrow("muse_delivery_unconfirmed");
      expect(await page.title()).toBe("1");
      html = fixture('history.pushState({}, "", "/thread/other")');
      await expect(loseResponse()).rejects.toThrow("muse_delivery_unconfirmed");
      expect(await page.title()).toBe("1");
      html = fixture("", "", "既存の下書き");
      await expect(send(5_000)).rejects.toMatchObject({ reason: "composer" });
      expect(await page.locator("#box").inputValue()).toBe("既存の下書き");
      expect(await page.title()).toBe("");
      html = "<button>Sign in</button>";
      await expect(send()).rejects.toMatchObject({ reason: "sign_in_required" });
      html = '<button hidden data-testid="hatch-chat-compose"></button>';
      await expect(send(900)).rejects.toBeInstanceOf(BeforeMuseSend);
    } finally {
      await browser.close();
    }
  },
  45_000,
);

it.runIf(process.env.QT_MUSE_TEST_CHROME)(
  "応答消失後の復旧は本人の指示書全体が再読込後も一致する場合だけ",
  async () => {
    const browser = await chromium.launch({ executablePath: process.env.QT_MUSE_TEST_CHROME });
    try {
      const page = await browser.newPage();
      const owner = {
        lease_id: "lse_0123456789abcdef",
        task_id: "tsk_0123456789abcdef",
        digest: createHash("sha256").update(`${goal}\n`).digest("hex"),
      };
      const url = "https://muse.ai/thread/target";
      let suffix = "";
      let role = "user";
      await page.route("**/*", (route) =>
        route.fulfill({
          contentType: "text/html",
          body: `<meta charset="utf-8">
     <div data-testid="hatch-thread-row" onclick="location.href='/thread/main'">メインチャット</div>
     <div data-testid="hatch-thread-row" onclick="location.href='/thread/target'">確認</div>
     ${route.request().url() === url ? `<div data-message-item data-message-role="${role}" style="white-space: pre-wrap">自分: ${goal}${suffix}</div>` : ""}`,
        }),
      );
      const recover = () => recoverSideChat(page, owner, Date.now() + 9000);
      await expect(recover()).resolves.toBe(url);
      suffix = "別の依頼";
      await expect(recover()).resolves.toBeNull();
      suffix = "";
      role = "assistant";
      await expect(recover()).resolves.toBeNull();
    } finally {
      await browser.close();
    }
  },
  30000,
);

it.runIf(process.env.QT_MUSE_TEST_CHROME)(
  "状態の照会で画面が止まっても今回のページだけを終了する",
  async () => {
    const browser = await chromium.launch({ executablePath: process.env.QT_MUSE_TEST_CHROME });
    try {
      const page = await browser.newPage();
      const driver = new MuseDriver();
      vi.spyOn(driver, "open").mockResolvedValue(page);
      await page.route("**/*", (route) =>
        route.fulfill({ contentType: "text/html", body: "<div>準備中</div>" }),
      );
      await expect(
        driver.status("https://muse.ai/thread/test", undefined, [], 600),
      ).rejects.toMatchObject({ name: "TimeoutError" });
      expect(page.isClosed()).toBe(true);
      expect(browser.isConnected()).toBe(true);
    } finally {
      await browser.close();
    }
  },
  10000,
);

it.runIf(process.env.QT_MUSE_TEST_CHROME)(
  "使用量の取得でログインを求められたら、サインイン切れとして止まる",
  async () => {
    const browser = await chromium.launch({ executablePath: process.env.QT_MUSE_TEST_CHROME });
    try {
      const page = await browser.newPage();
      await page.route("**/*", (route) =>
        route.fulfill({ contentType: "text/html", body: "<button>Sign in</button>" }),
      );
      const driver = new MuseDriver();
      vi.spyOn(driver, "open").mockResolvedValue(page);
      vi.spyOn(driver, "close").mockResolvedValue();
      await expect(driver.usage()).rejects.toMatchObject({ reason: "sign_in_required" });
    } finally {
      await browser.close();
    }
  },
  45_000,
);

it.runIf(process.env.QT_MUSE_TEST_CHROME)(
  "画面が操作できるまで時間がかかっても、待ってサイドチャットを開いて送る",
  async () => {
    const browser = await chromium.launch({ executablePath: process.env.QT_MUSE_TEST_CHROME });
    try {
      const page = await browser.newPage();
      const body = `<meta charset="utf-8">
        <div id="app" inert>
          <button id="side" aria-label="サイドチャット" aria-expanded="false" onclick="side.setAttribute('aria-expanded', 'true'); setTimeout(() => newChat.hidden = false, 500)">…</button>
          <button hidden id="newChat" onclick="setTimeout(() => box.hidden = false, 700)">新しいサイドチャット</button>
          <textarea hidden id="box" aria-label="メッセージ"></textarea>
        </div>
        <script>
          setTimeout(() => app.removeAttribute("inert"), 8000);
          let count = 0;
          box.onkeydown = (e) => {
            if (e.key !== "Enter") return;
            e.preventDefault();
            document.title = String(++count);
            const item = document.createElement("div");
            item.setAttribute("data-message-item", "");
            item.setAttribute("data-message-role", "user");
            item.textContent = box.value;
            document.body.appendChild(item);
            history.pushState({}, "", "/thread/slow-01");
          };
        </script>`;
      await page.route("**/*", (route) => route.fulfill({ contentType: "text/html", body }));
      await expect(submitSideChat(page, goal, Date.now() + 40_000)).resolves.toBe(
        "https://muse.ai/thread/slow-01",
      );
      expect(await page.title()).toBe("1");
    } finally {
      await browser.close();
    }
  },
  45_000,
);

it.runIf(process.env.QT_MUSE_TEST_CHROME)(
  "画面が操作できるまで時間がかかっても、待って使用量を読む",
  async () => {
    const browser = await chromium.launch({ executablePath: process.env.QT_MUSE_TEST_CHROME });
    try {
      const page = await browser.newPage();
      const body = `<meta charset="utf-8">
        <div id="app" inert><button data-testid="hatch-dock-more" onclick="setTimeout(() => menu.hidden = false, 1500)">…</button></div>
        <div id="menu" role="menu" hidden><button role="menuitem" onclick="box.hidden = false; setTimeout(() => week.hidden = false, 1500); setTimeout(() => extra.hidden = false, 2200)">設定</button></div>
        <div id="box" role="dialog" hidden>利用状況
          <div id="week" hidden><p>1週間の上限は12月25日にリセットされます</p><p>54%使用済み</p></div>
          <div id="extra" hidden><p>追加のトークン</p><p>22%使用済み(残り31億トークン)</p></div>
        </div>
        <script>setTimeout(() => app.removeAttribute("inert"), 7000)</script>`;
      await page.route("**/*", (route) => route.fulfill({ contentType: "text/html", body }));
      const driver = new MuseDriver();
      vi.spyOn(driver, "open").mockResolvedValue(page);
      vi.spyOn(driver, "close").mockResolvedValue();
      expect((await driver.usage()).windows).toMatchObject([
        { kind: "seven_day", percent_used: 54 },
        { kind: "extra_tokens", percent_used: 22 },
      ]);
    } finally {
      await browser.close();
    }
  },
  45_000,
);

it.runIf(process.env.QT_MUSE_TEST_CHROME)(
  "残ったブラウザがプロファイルを握っていても、止めて開き直す",
  async () => {
    const { mkdtempSync, existsSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { spawn } = await import("node:child_process");
    const { stopProfileBrowser } = await import("../src/profile-reset.js");
    const dir = mkdtempSync(join(tmpdir(), "qt-muse-profile-"));
    const stuck = spawn(
      process.env.QT_MUSE_TEST_CHROME as string,
      ["--headless=new", `--user-data-dir=${dir}`, "--no-first-run", "about:blank"],
      { stdio: "ignore" },
    );
    try {
      for (let i = 0; i < 50 && !existsSync(join(dir, "SingletonLock")); i++)
        await new Promise((r) => setTimeout(r, 100));
      expect(await stopProfileBrowser(dir)).toBeGreaterThan(0);
      expect(stuck.exitCode !== null || stuck.signalCode !== null || stuck.killed).toBe(true);
      expect(existsSync(join(dir, "SingletonLock"))).toBe(false);
      const context = await chromium.launchPersistentContext(dir, {
        executablePath: process.env.QT_MUSE_TEST_CHROME,
        headless: true,
      });
      await context.close();
    } finally {
      stuck.kill("SIGKILL");
    }
  },
  45_000,
);
