import { parseBriefHeaders } from "@quartetto/core/pure/brief";
import { MUSE_NOT_SENT, type MuseNotSentReason, isMuseThread } from "@quartetto/core/pure/muse-run";
import type { Locator, Page } from "playwright-core";
import { MUSE_BASE_URL, SELECTORS } from "./selectors.js";

// 送信キーの操作を試みた後は、時間切れでもこの例外を使わない。
export class BeforeMuseSend extends Error {
  constructor(readonly reason: MuseNotSentReason) {
    super(MUSE_NOT_SENT[reason]);
  }
}

export function threadUrl(raw: string): string | null {
  const url = new URL(raw);
  if (url.origin !== MUSE_BASE_URL || url.username || url.password) return null;
  const canonical = url.origin + url.pathname.replace(/\/$/, "");
  return isMuseThread(canonical) ? canonical : null;
}

const loginButton = (page: Page) =>
  page.getByRole("button", { name: /^(ログイン|サインイン|log in|sign in)$/i }).first();

/** Muse の画面がログインを求めているか */
export async function museSignInRequired(page: Page) {
  const url = new URL(page.url());
  return (
    (url.origin === MUSE_BASE_URL && /^\/(?:login|sign-?in|auth)(?:\/|$)/i.test(url.pathname)) ||
    (await loginButton(page).isVisible())
  );
}

function checkOrigin(page: Page) {
  const url = new URL(page.url());
  if (
    url.origin !== MUSE_BASE_URL ||
    url.username ||
    url.password ||
    /^\/(?:login|sign-?in|auth)(?:\/|$)/i.test(url.pathname)
  )
    throw new BeforeMuseSend("sign_in_required");
}

function remaining(end: number, max: number) {
  const left = end - Date.now();
  if (left <= 0) throw new Error("Muse の画面を待つ時間が切れました");
  return Math.min(left, max);
}

export async function findNewSideChat(page: Page, end: number): Promise<Locator> {
  const button = page
    .locator(SELECTORS.newSideChatCss)
    .or(
      page.getByRole("button", {
        name: new RegExp(`^(?:${SELECTORS.newSideChatNames.join("|")})$`, "i"),
      }),
    )
    .filter({ visible: true })
    .first();
  const toggle = page.locator(SELECTORS.sideChatsCss).filter({ visible: true }).first();
  const login = loginButton(page);
  let tried = false;
  let started = Date.now();
  for (;;) {
    checkOrigin(page);
    if (await button.isVisible()) {
      await button.click({ trial: true, timeout: remaining(end, 120_000) });
      return button;
    }
    if (await login.isVisible()) throw new BeforeMuseSend("sign_in_required");
    // 端末が重いと、表示されてから操作できるまで (inert が外れるまで) 20 秒近くかかる。
    if (await page.locator("[inert]").filter({ has: toggle }).count()) started = Date.now();
    else if (
      !tried &&
      (await toggle.isVisible()) &&
      !(await page.locator(SELECTORS.threadRowCss).filter({ visible: true }).count())
    ) {
      const open = await toggle
        .getAttribute("aria-expanded", { timeout: remaining(end, 2_000) })
        .catch(() => null);
      if (open === "false" || (open !== "true" && Date.now() - started >= 2000)) {
        tried = await toggle.click({ timeout: remaining(end, 4_000) }).then(
          () => true,
          () => false,
        );
      }
    }
    await page.waitForTimeout(remaining(end, 250));
  }
}

async function prepare(page: Page, goal: string, end: number) {
  let phase: MuseNotSentReason = "navigation";
  try {
    await page.goto(MUSE_BASE_URL, { waitUntil: "commit", timeout: remaining(end, 45_000) });
    phase = "new_side_chat";
    // Mac が混むと画面がそろうまで 1 分を超えるため、入力と送信の 70 秒を残して待つ。
    const button = await findNewSideChat(
      page,
      Math.max(Math.min(end, Date.now() + 45_000), end - 70_000),
    );
    checkOrigin(page);
    const previous = threadUrl(page.url());
    await button.click({ timeout: remaining(end, 30_000) });
    phase = "composer";
    const input = page
      .locator(SELECTORS.composerLabels.map((label) => `textarea[aria-label="${label}"]`).join(","))
      .filter({ visible: true });
    // 表示切替の途中に前の会話の入力欄や下書きが残っていても書き込まない。
    const until = Math.min(end, Date.now() + 40_000);
    await page.waitForTimeout(remaining(until, 600));
    for (;;) {
      checkOrigin(page);
      const current = threadUrl(page.url());
      if (
        (!previous || current !== previous) &&
        (await input.count()) === 1 &&
        (await input.isEditable({ timeout: remaining(until, 1_000) })) &&
        (await input.inputValue({ timeout: remaining(until, 1_000) })) === "" &&
        (await page.locator(SELECTORS.messageItemCss).filter({ visible: true }).count()) === 0
      )
        break;
      await page.waitForTimeout(remaining(until, 200));
    }
    const initial = threadUrl(page.url());
    await input.click({ timeout: remaining(end, 4_000) });
    checkOrigin(page);
    if (
      !(await input.evaluate(
        (el) => el === document.activeElement && (el as HTMLTextAreaElement).value === "",
      )) ||
      threadUrl(page.url()) !== initial
    )
      throw new BeforeMuseSend("composer");
    await page.keyboard.insertText(goal);
    await page.waitForTimeout(remaining(end, 350));
    checkOrigin(page);
    if (
      threadUrl(page.url()) !== initial ||
      !(await input.evaluate((el) => el === document.activeElement)) ||
      (await input.inputValue({ timeout: remaining(end, 2_000) })) !== goal.replace(/\r\n?/g, "\n")
    )
      throw new BeforeMuseSend("composer");
    return { initial, previous };
  } catch (err) {
    if (err instanceof BeforeMuseSend) throw err;
    throw new BeforeMuseSend(phase);
  }
}

// 先に URL が発行される画面では、その URL だけで送信済みにしない。
// 送信直後の /thread/new は threadUrl が null を返すので、会話の ID に変わるまで待つ。
// 指示書の先頭にある担当 ID を本人が送った吹き出しだけで照合する。
export async function hasOutgoingBrief(page: Page, owner: { lease_id: string; task_id: string }) {
  const marker = `QT-LEASE: ${owner.lease_id} QT-TASK: ${owner.task_id}`;
  return page
    .locator(SELECTORS.outgoingItemCss)
    .filter({ visible: true })
    .evaluateAll(
      (items, header) =>
        items.some((item) => {
          const text = ((item as HTMLElement).innerText || item.textContent || "")
            .replace(/^\s*(?:自分|You)\s*[:：]\s*/, "")
            .replace(/\s+/g, " ")
            .trim();
          return text === header || text.startsWith(`${header} `);
        }),
      marker,
    );
}

export async function submitSideChat(
  page: Page,
  goal: string,
  end: number,
  beforeSend?: () => void,
) {
  const { initial, previous } = await prepare(page, goal, end);
  const { lease_id, task_id } = parseBriefHeaders(goal);
  beforeSend?.();
  // ここから先は Enter の応答自体が失われた場合も未送信とは断定できない。
  try {
    await page.keyboard.press("Enter");
    const until = Math.min(end, Date.now() + 65_000);
    for (;;) {
      const url = threadUrl(page.url());
      if (url && url !== previous) {
        if (
          ((!lease_id || !task_id) && url !== initial) ||
          (lease_id &&
            task_id &&
            (await hasOutgoingBrief(page, { lease_id, task_id })) &&
            threadUrl(page.url()) === url)
        )
          return url;
      }
      await page.waitForTimeout(remaining(until, 250));
    }
  } catch {
    throw new Error("muse_delivery_unconfirmed");
  }
}

// Enter 直後に接続が切れたときだけ、直近のサイドチャットに同じ指示書が
// 送られていないかを確認。本文と題名はブラウザから取り出さない。
export async function recoverSideChat(
  page: Page,
  owner: { lease_id: string; task_id: string; digest: string },
  end: number,
) {
  await page.goto(MUSE_BASE_URL, {
    waitUntil: "domcontentloaded",
    timeout: remaining(end, 12_000),
  });
  checkOrigin(page);
  const rows = page.locator(SELECTORS.threadRowCss).filter({ visible: true });
  if (!(await rows.count())) {
    const toggle = page.locator(SELECTORS.sideChatsCss).filter({ visible: true }).first();
    if (
      (await toggle.isVisible()) &&
      (await toggle.getAttribute("aria-expanded", { timeout: remaining(end, 1_000) })) !== "true"
    )
      await toggle.click({ timeout: remaining(end, 2500) });
  }
  await rows.first().waitFor({ state: "visible", timeout: remaining(end, 6_000) });
  const count = Math.min(5, await rows.count());
  for (let i = 0; i < count; i++) {
    const row = rows.nth(i);
    if (!(await row.isVisible())) break;
    checkOrigin(page);
    if (
      await row.evaluate(
        (el, titles) =>
          titles.some(
            (t) =>
              el.getAttribute("title") === t ||
              el.querySelector("span[title]")?.getAttribute("title") === t ||
              (el as HTMLElement).innerText.trim().split("\n")[0] === t,
          ),
        [...SELECTORS.mainChatTitles],
      )
    )
      continue;
    const before = page.url();
    const current =
      (await row.getAttribute("aria-current", { timeout: remaining(end, 1_000) })) === "page";
    if (!current) {
      await row.click({ timeout: remaining(end, 2_000) });
      await page
        .waitForURL((u) => u.href !== before, {
          waitUntil: "commit",
          timeout: remaining(end, 2500),
        })
        .catch(() => {});
      if (page.url() === before) continue;
    }
    const url = threadUrl(page.url());
    if (!url) continue;
    const bubbles = page.locator(SELECTORS.outgoingItemCss).filter({ visible: true });
    await bubbles
      .first()
      .waitFor({ state: "visible", timeout: remaining(end, 2_000) })
      .catch(() => {});
    if (threadUrl(page.url()) !== url || !(await hasOutgoingBrief(page, owner))) continue;
    // 同じ見出しを引用した別の指示を採用しない。DOM の切替直後の前の会話も
    // 避けるため、必ずその URL を直接開き直して担当と本文の両方を確かめる。
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: remaining(end, 6_000) });
    await bubbles.first().waitFor({ state: "visible", timeout: remaining(end, 4_000) });
    if (threadUrl(page.url()) !== url || !(await hasOutgoingBrief(page, owner))) return null;
    const ok = await bubbles.evaluateAll(async (items, digest) => {
      for (const el of items) {
        for (const raw of [(el as HTMLElement).innerText, el.textContent ?? ""]) {
          const text = raw.replace(/^\s*(?:自分|You)\s*[:：]\s*/, "");
          if (!text.startsWith("QT-LEASE: ")) continue;
          for (const value of [text, `${text}\n`]) {
            const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
            if (
              Array.from(new Uint8Array(hash), (n) => n.toString(16).padStart(2, "0")).join("") ===
              digest
            )
              return true;
          }
        }
      }
      return false;
    }, owner.digest);
    if (ok && threadUrl(page.url()) === url) return url;
    return null;
  }
  return null;
}
