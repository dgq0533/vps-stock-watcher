#!/usr/bin/env node
// 高频 CN2 GIA VPS 库存守卫（零第三方依赖，Node 20+）
// 支持：Windows 本地 3 分钟静默巡检（桌面 Toast + 提示音 + 自动弹浏览器 + 微信推送）
// 以及：GitHub Actions 24 小时云端兜底（CI 模式 + 微信 PushPlus / Server酱推送）

import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CONFIG_PATH = path.join(__dirname, ".vps-guard.env.json");
const STATE_PATH = path.join(__dirname, ".vps-guard-state.json");
const LOG_PATH = path.join(__dirname, ".vps-guard.log");

const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36";

const ARGS = new Set(process.argv.slice(2));
const IS_CI = ARGS.has("--ci") || process.env.CI === "true" || process.env.GITHUB_ACTIONS === "true";
const IS_TEST_NOTIFY = ARGS.has("--test-notify");
const IS_DRY_RUN = ARGS.has("--dry-run");
const IS_VERBOSE = ARGS.has("--verbose") || IS_CI || IS_TEST_NOTIFY || IS_DRY_RUN;

// 搬瓦工重点监控 pid（仅保留真 CN2 GIA 电信优化限量版；已剔除日本移动 CMI 回程的 SAKURABOX pid=154）
const BWH_TARGETS = [
  { pid: 157, name: "搬瓦工 MEGABOX-PRO", price: "$49/年", route: "洛杉矶 DC1 电信 CN2 GIA + CMIN2" },
  { pid: 156, name: "搬瓦工 BIGGERBOX-PRO", price: "$39/年", route: "洛杉矶 DC1 电信 CN2 GIA + CMIN2" },
  { pid: 153, name: "搬瓦工 POWERBOX 限量版", price: "$45/年", route: "洛杉矶三网回程 CN2 GIA" },
  { pid: 155, name: "搬瓦工限量版(pid=155)", price: "限量特价", route: "CN2 GIA 优化线路" },
  { pid: 158, name: "搬瓦工限量版(pid=158)", price: "限量特价", route: "CN2 GIA 优化线路" },
  { pid: 179, name: "搬瓦工限量版(pid=179)", price: "限量特价", route: "CN2 GIA 优化线路" },
];

function nowCn() {
  return new Date().toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false });
}

function loadConfig() {
  let fileCfg = {};
  if (fs.existsSync(CONFIG_PATH)) {
    try {
      fileCfg = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
    } catch (err) {
      logLine(`WARN: 解析配置文件失败: ${err.message}`);
    }
  }
  return {
    pushplusToken: (process.env.PUSHPLUS_TOKEN || fileCfg.pushplusToken || "").trim(),
    serverChanKey: (process.env.SERVERCHAN_KEY || fileCfg.serverChanKey || "").trim(),
    maxAnnualUsd: Number(process.env.MAX_ANNUAL_USD || fileCfg.maxAnnualUsd || 115),
    openBrowserOnHit: fileCfg.openBrowserOnHit !== false,
    toastOnHit: fileCfg.toastOnHit !== false,
    dedupeHours: Number(fileCfg.dedupeHours || 6),
    ciMsgWindowMinutes: Number(process.env.CI_MSG_WINDOW_MINUTES || fileCfg.ciMsgWindowMinutes || 480),
  };
}

function loadState() {
  if (IS_CI) return { initialized: true, alerted: {}, seenTgTimes: {} };
  if (!fs.existsSync(STATE_PATH)) {
    return { initialized: false, alerted: {}, seenTgTimes: {} };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(STATE_PATH, "utf8"));
    return {
      initialized: Boolean(parsed.initialized),
      alerted: parsed.alerted || {},
      seenTgTimes: parsed.seenTgTimes || {},
    };
  } catch {
    return { initialized: false, alerted: {}, seenTgTimes: {} };
  }
}

function saveState(state) {
  if (IS_CI || IS_DRY_RUN) return;
  // 清理超过 7 天的过期记录，避免文件膨胀
  const cutoff = Date.now() - 7 * 24 * 3600 * 1000;
  for (const [k, ts] of Object.entries(state.alerted)) {
    if (typeof ts !== "number" || ts < cutoff) delete state.alerted[k];
  }
  fs.writeFileSync(STATE_PATH, JSON.stringify(state, null, 2), "utf8");
}

function logLine(msg) {
  const line = `[${nowCn()}] ${msg}`;
  if (IS_VERBOSE) console.log(line);
  if (!IS_CI) {
    try {
      let existing = "";
      if (fs.existsSync(LOG_PATH)) {
        existing = fs.readFileSync(LOG_PATH, "utf8");
        const lines = existing.split(/\r?\n/).filter(Boolean);
        if (lines.length > 300) {
          existing = lines.slice(-200).join("\n") + "\n";
        }
      }
      fs.writeFileSync(LOG_PATH, existing + line + "\n", "utf8");
    } catch {
      // ignore log error
    }
  }
}

async function fetchText(url, timeoutMs = 10000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      headers: { "User-Agent": UA },
      redirect: "follow",
      signal: ctrl.signal,
    });
    return { ok: res.ok, status: res.status, url: res.url, text: await res.text() };
  } catch (err) {
    return { ok: false, status: 0, url, error: err.message || String(err), text: "" };
  } finally {
    clearTimeout(timer);
  }
}

async function fetchTelegramChannel(url, limit = 8, options = {}) {
  const {
    timeoutMs = 10000,
    maxRetries = 1,
    retryDelayMs = 1500,
    fetcher = fetchText,
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  } = options;

  let res = await fetcher(url, timeoutMs);
  let items = res.ok ? parseTelegram(res.text || "", limit) : [];
  let attempts = 1;

  while ((!res.ok || items.length === 0) && attempts <= maxRetries) {
    if (retryDelayMs > 0) await sleep(retryDelayMs);
    attempts += 1;
    res = await fetcher(url, timeoutMs);
    items = res.ok ? parseTelegram(res.text || "", limit) : [];
  }

  return {
    res,
    items,
    attempts,
    retried: attempts > 1,
    failed: !res.ok || items.length === 0,
  };
}

function parseTelegram(html, limit = 8) {
  const re = /<div class="tgme_widget_message_text[^>]*>([\s\S]*?)<\/div>[\s\S]*?datetime="([^"]+)"/g;
  const items = [];
  let m;
  while ((m = re.exec(html)) !== null) {
    const rawHtml = m[1];
    const links = [...rawHtml.matchAll(/href="(https?:\/\/[^"]+)"/gi)].map((x) => x[1].replace(/&amp;/g, "&"));
    const text = rawHtml
      .replace(/<br\s*\/?>/gi, " ")
      .replace(/<[^>]+>/g, "")
      .replace(/&#036;/g, "$")
      .replace(/&#33;/g, "!")
      .replace(/&amp;/g, "&")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&quot;/g, '"')
      .replace(/\s+/g, " ")
      .trim();
    const ts = Date.parse(m[2]) || 0;
    items.push({ time: m[2], ts, text, links });
  }
  return items.slice(-limit);
}

function extractAnnualUsd(text) {
  const prices = [];
  for (const m of text.matchAll(/\$\s*(\d+(?:\.\d+)?)\s*(?:USD)?\s*\/\s*(?:Annually|Year|Yr|年)/gi)) {
    const v = parseFloat(m[1]);
    if (Number.isFinite(v)) prices.push(v);
  }
  for (const m of text.matchAll(/\$\s*(\d+(?:\.\d+)?)\s*(?:USD)?\s*\/\s*(?:Monthly|Month|Mo|月)/gi)) {
    const v = parseFloat(m[1]) * 12;
    if (Number.isFinite(v)) prices.push(v);
  }
  for (const m of text.matchAll(/\$\s*(\d+(?:\.\d+)?)\s*(?:USD)?\s*\/\s*(?:Quarterly|Quarter|季度)/gi)) {
    const v = parseFloat(m[1]) * 4;
    if (Number.isFinite(v)) prices.push(v);
  }
  return prices.length > 0 ? Math.min(...prices) : null;
}

async function checkBwhCart(target) {
  const url = `https://bwh81.net/cart.php?a=add&pid=${target.pid}`;
  const r = await fetchText(url, 8000);
  if (!r.ok || !r.text) return null;
  const h = r.text;
  if (/Out of Stock|Invite code|not available|Product not found|Just a moment|cf-browser-verification/i.test(h)) {
    return null;
  }
  if (/Configure|Order Summary/i.test(h)) {
    const titleMatch =
      h.match(/<div class="product-info">[\s\S]*?<strong>([^<]+)<\/strong>/i) ||
      h.match(/<span class="title">([^<]+)<\/span>/i);
    const title = titleMatch ? titleMatch[1].trim() : target.name;
    return {
      key: `bwh-cart-${target.pid}`,
      vendor: "搬瓦工",
      title: `${target.name}${title && title !== target.name ? ` (${title})` : ""}`,
      price: target.price,
      route: target.route,
      url,
      detail: `购物车实扫有货 (pid=${target.pid})，优惠码留空直接结账`,
    };
  }
  return null;
}

function checkBwhStatusPage(html, maxAnnualUsd) {
  const hits = [];
  if (!html) return hits;
  const rows = [...html.matchAll(/<tr[\s\S]*?<\/tr>/gi)].map((m) => m[0]);
  const knownPids = new Set(BWH_TARGETS.map((t) => String(t.pid)));
  for (const row of rows) {
    const clean = row.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
    if (!/有货/.test(clean) || /下架|缺货/.test(clean)) continue;
    const pid = (row.match(/pid=(\d+)/i) || [])[1] || "";
    // 排除已知普通 KVM 套餐（pid 44/45）及日本移动回程 SAKURABOX（pid 154，电信晚高峰不如 CN2 GIA）
    if (pid === "44" || pid === "45" || pid === "154" || /SAKURABOX/i.test(clean)) continue;
    if (!/限量|BOX|PLAN|CN2|GIA/i.test(clean)) continue;
    const annualUsd = extractAnnualUsd(clean);
    if (annualUsd === null || annualUsd > maxAnnualUsd) continue;
    if (knownPids.has(pid)) continue; // 避免与直扫重复
    const url = pid ? `https://bwh81.net/cart.php?a=add&pid=${pid}` : "https://status.bwgyhw.cn/";
    hits.push({
      key: `bwh-status-${pid || clean.slice(0, 24)}`,
      vendor: "搬瓦工(新品侦测)",
      title: clean.slice(0, 60),
      price: `$${annualUsd}/年`,
      route: "CN2 GIA / 限量优化线路",
      url,
      detail: `status.bwgyhw.cn 侦测到预算内有货套餐: ${clean.slice(0, 120)}`,
    });
  }
  return hits;
}

function isFreshMessage(channel, item, state, cfg) {
  const now = Date.now();
  const maxAgeMs = (IS_CI ? cfg.ciMsgWindowMinutes : 120) * 60 * 1000;
  if (item.ts && now - item.ts > maxAgeMs) return false;
  if (!IS_CI) {
    const lastSeen = state.seenTgTimes[channel] || 0;
    if (item.ts <= lastSeen) return false;
  }
  return true;
}

function checkDmitNews(items, state, cfg, options = {}) {
  const {
    channelKey = "dmitnews",
    vendorLabel = "DMIT 官方频道",
    requireActionSignal = false,
  } = options;
  const hits = [];
  for (const it of items) {
    if (!isFreshMessage(channelKey, it, state, cfg)) continue;
    const t = it.text;
    const links = Array.isArray(it.links) ? it.links : [];
    const hasPro = /\bPRO\b(?!-rata)|LAX\.?Pro|\bsPro\b|CN2\s*GIA|MALIBU|LAX\.?(?:AS3|AN4|AN5)\.?Pro/i.test(t);
    const hasRestock =
      /补货|开放|重开|购买|现货|促销|活动|特价|上线|放货|\brestock(?:ed)?\b|\bavailable\b|\bin\s*stock\b|\bpromo(?:tion)?\b|\bspecial(?:s)?\b|\bsale\b|\blaunch(?:ed)?\b|\bnew\s*year\b|\border\s*now\b/i.test(
        t
      );
    // 排除否定、终态售罄、误报、纯故障/维护/换IP通知、英文状态单等级头标与条件句/带宽描述；背景提及 sold out 且含明确补货/闪购词时不误杀
    if (
      /卖完了|已售罄|误报|暂时关闭|没有了|故障|降级|异常|Cogent|Official X|\bmaintenance\b|\b(?:is|are|now|all)\s+(?:sold\s*out|out\s*of\s*stock)\b/i.test(
        t
      ) ||
      /(?:Major|Minor|Critical|Informational|For\s+information|Advisory|Service\s+impact)\s*·/i.test(t) ||
      /\b(?:degradation|degraded|outages?|packet\s+loss|anomalies|emergency\s+cutover|cable\s+fault|network\s+disruption|C2\s+Abuse|Self-Managed\s+IP|security\s+updates)\b/i.test(
        t
      ) ||
      /\bonce\s+(?:it\s+is\s+|they\s+are\s+)?restocked\b|\bavailable\s+bandwidth\b|\b(?:updates|information)\s+as\s+(?:they|more\s+information)\s+become(?:s)?\s+available\b|\bETR\s+is\s+not\s+yet\s+available\b/i.test(
        t
      )
    ) {
      continue;
    }
    if (/售罄|\bsold\s*out\b|\bout\s*of\s*stock\b/i.test(t) && !hasRestock) continue;
    if (!hasPro || !hasRestock) continue;
    const annualUsd = extractAnnualUsd(t);
    if (annualUsd !== null && annualUsd > cfg.maxAnnualUsd) continue;
    const officialDomainRe = /(?:^|\/\/)(?:[\w-]+\.)?(?:dmithost\.net|dmit\.io)(?:\/|$)/i;
    if (requireActionSignal) {
      const hasOfficialDomain =
        links.some((u) => officialDomainRe.test(u)) ||
        /(?:^|[\s(/"'])(?:https?:\/\/)?(?:[\w-]+\.)?(?:dmithost\.net|dmit\.io)(?:\/|[\s)"']|$)/i.test(t);
      const hasExplicitPrice =
        annualUsd !== null || /\$\s*\d+(?:\.\d+)?|\b\d+(?:\.\d+)?\s*USD\b/i.test(t);
      const hasPromoSignal =
        /\b(?:coupon|promo\s*code|discount\s*code)\b|\b\d+%\s*(?:off|recurring|discount)\b/i.test(t);
      if (!(hasOfficialDomain || hasExplicitPrice || hasPromoSignal)) continue;
    }
    const url =
      links.find((u) => officialDomainRe.test(u)) ||
      "https://act.dmithost.net/laxan3pro";
    hits.push({
      key: `${channelKey}-${it.time}`,
      vendor: vendorLabel,
      title: "DMIT LAX.Pro 补货/重开动态",
      price: annualUsd ? `约 $${annualUsd.toFixed(1)}/年` : "请立即核对页面价格",
      route: "LAX Pro (三网 CN2 GIA)",
      url,
      detail: `${t.slice(0, 180)}（切勿误选 T1 国际线或 EB 移动线）`,
    });
  }
  return hits;
}

function checkHostmonitDmit(items, state, cfg) {
  const hits = [];
  for (const it of items) {
    if (!isFreshMessage("hostmonit_dmit", it, state, cfg)) continue;
    const t = it.text;
    // 严格排除缺货、T1 国际线、EB 移动线
    if (/🔴\s*0|缺货|Out of Stock/i.test(t)) continue;
    if (/\bT1\b|Tier1|\bEB\b|Eyeball|国际线路/i.test(t)) continue;
    if (!/Pro|CN2GIA|CN2\s*GIA/i.test(t)) continue;
    const annualUsd = extractAnnualUsd(t);
    if (annualUsd !== null && annualUsd > cfg.maxAnnualUsd) continue;
    const url =
      it.links.find((u) => /dmit\.io/i.test(u)) ||
      "https://act.dmithost.net/laxan3pro";
    const nameMatch = t.match(/DMIT\s*-\s*\[([^\]]+)\]/i);
    hits.push({
      key: `hostmonit-dmit-${it.time}`,
      vendor: "DMIT (HostMonit)",
      title: nameMatch ? `DMIT ${nameMatch[1]}` : "DMIT LAX.Pro 有货信号",
      price: annualUsd ? `折合 $${annualUsd.toFixed(1)}/年` : "见下单页",
      route: "CN2 GIA 优化线路",
      url,
      detail: t.slice(0, 180),
    });
  }
  return hits;
}

function checkHostmonitBwg(items, state, cfg) {
  const hits = [];
  for (const it of items) {
    if (!isFreshMessage("hostmonit_bwg", it, state, cfg)) continue;
    const t = it.text;
    if (/🔴\s*0|缺货|Out of Stock|移除/i.test(t)) continue;
    if (!/CN2GIA|CN2\s*GIA|MEGABOX|BIGGERBOX|POWERBOX|THE PLAN/i.test(t)) continue;
    const annualUsd = extractAnnualUsd(t);
    if (annualUsd !== null && annualUsd > cfg.maxAnnualUsd) continue;
    const url =
      it.links.find((u) => /bwh81\.net|bandwagonhost/i.test(u)) ||
      "https://status.bwgyhw.cn/";
    hits.push({
      key: `hostmonit-bwg-${it.time}`,
      vendor: "搬瓦工 (HostMonit)",
      title: (t.match(/BandwagonHost\s*-\s*([^\(\💰]+)/i)?.[1] || "搬瓦工 CN2 GIA 有货").trim(),
      price: annualUsd ? `$${annualUsd.toFixed(1)}/年` : "见下单页",
      route: "CN2 GIA 优化线路",
      url,
      detail: t.slice(0, 180),
    });
  }
  return hits;
}

function checkBwgNews(items, state, cfg) {
  const hits = [];
  for (const it of items) {
    if (!isFreshMessage("banwagongnews", it, state, cfg)) continue;
    const t = it.text;
    // 排除纯 SAKURABOX 移动线（除非同帖含主攻 CN2 GIA 机型）
    if (/SAKURABOX|pid=154\b/i.test(t) && !/MEGABOX|BIGGERBOX|POWERBOX/i.test(t)) continue;
    // 明确终态售罄/缺货/下架直接跳过；普通背景词仅在不含正向补货词时跳过
    if (/已售罄|已经售罄|已缺货|已经缺货|已无货|售罄了|卖完了|已下架|已经下架|已移除/i.test(t)) continue;
    const hasPositiveRestock = /补货|重新有货|恢复有货|现货|上新|放货/i.test(t);
    if (/移除|下架|缺货|售罄/i.test(t) && !hasPositiveRestock) continue;
    if (!/补货|有货|限量|上新|MEGABOX|BIGGERBOX|POWERBOX|THE PLAN|CN2/i.test(t)) continue;
    const annualUsd = extractAnnualUsd(t);
    if (annualUsd !== null && annualUsd > cfg.maxAnnualUsd) continue;
    hits.push({
      key: `bwgnews-${it.time}`,
      vendor: "搬瓦工频道 (@banwagongnews)",
      title: "搬瓦工频道发布补货/上新通知",
      price: annualUsd ? `$${annualUsd.toFixed(1)}/年` : "请立即核对",
      route: "核对是否为 CN2 GIA 限量款",
      url: "https://status.bwgyhw.cn/",
      detail: t.slice(0, 180),
    });
  }
  return hits;
}

async function sendWeChatPush(cfg, title, markdownBody) {
  const results = [];
  if (cfg.pushplusToken) {
    try {
      const res = await fetch("https://www.pushplus.plus/send", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          token: cfg.pushplusToken,
          title,
          content: markdownBody,
          template: "markdown",
        }),
        signal: AbortSignal.timeout(10000),
      });
      const json = await res.json().catch(() => ({}));
      results.push(`PushPlus: HTTP ${res.status} code=${json.code ?? "?"} msg=${json.msg ?? ""}`);
    } catch (err) {
      results.push(`PushPlus ERR: ${err.message}`);
    }
  }
  if (cfg.serverChanKey) {
    try {
      const body = new URLSearchParams({ title, desp: markdownBody });
      const res = await fetch(`https://sctapi.ftqq.com/${encodeURIComponent(cfg.serverChanKey)}.send`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: body.toString(),
        signal: AbortSignal.timeout(10000),
      });
      const json = await res.json().catch(() => ({}));
      results.push(`ServerChan: HTTP ${res.status} code=${json.code ?? "?"}`);
    } catch (err) {
      results.push(`ServerChan ERR: ${err.message}`);
    }
  }
  if (results.length === 0) {
    results.push("WeChat: 未配置 pushplusToken / serverChanKey，跳过手机推送");
  }
  return results;
}

function escapeXml(s) {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function psQuote(s) {
  return "'" + String(s).replace(/'/g, "''") + "'";
}

function triggerWindowsAlert(hits, cfg) {
  if (process.platform !== "win32" || IS_CI || IS_DRY_RUN) return;
  const first = hits[0];
  const lines = [];

  if (cfg.openBrowserOnHit) {
    const urls = [...new Set(hits.map((h) => h.url).filter((u) => /^https?:\/\//i.test(u)))].slice(0, 2);
    for (const url of urls) {
      lines.push(`Start-Process -FilePath ${psQuote(url)}`);
    }
  }

  if (cfg.toastOnHit && first) {
    const title = escapeXml(`【CN2 GIA 有货提醒】${first.vendor}`);
    const line1 = escapeXml(`${first.title} | ${first.price}`);
    const line2 = escapeXml(`${first.route} — 已自动打开下单页`);
    const toastXml = `<toast duration="long"><visual><binding template="ToastGeneric"><text>${title}</text><text>${line1}</text><text>${line2}</text></binding></visual><audio src="ms-winsoundevent:Notification.Looping.Alarm" loop="false"/></toast>`;
    lines.push(
      `[console]::beep(1000, 250); Start-Sleep -Milliseconds 120;`,
      `[console]::beep(1300, 250); Start-Sleep -Milliseconds 120;`,
      `[console]::beep(1600, 350);`,
      `try {`,
      `  [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null`,
      `  [Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null`,
      `  $xml = New-Object Windows.Data.Xml.Dom.XmlDocument`,
      `  $xml.LoadXml(${psQuote(toastXml)})`,
      `  $toast = [Windows.UI.Notifications.ToastNotification]::new($xml)`,
      `  [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe').Show($toast)`,
      `} catch {`,
      `  Add-Type -AssemblyName PresentationFramework`,
      `  [System.Windows.MessageBox]::Show(${psQuote(`${first.title} | ${first.price}\n${first.route}\n${first.url}`)}, 'CN2 GIA 有货提醒', 'OK', 'Information') | Out-Null`,
      `}`
    );
  }

  if (lines.length === 0) return;
  const encoded = Buffer.from(lines.join("\n"), "utf16le").toString("base64");
  const r = spawnSync(
    "powershell.exe",
    ["-NoProfile", "-WindowStyle", "Hidden", "-EncodedCommand", encoded],
    { windowsHide: true, timeout: 10000, encoding: "utf8" }
  );
  if (r.status !== 0 && r.stderr) {
    logLine(`WARN: Windows alert stderr: ${r.stderr.trim().slice(0, 200)}`);
  }
}

async function main() {
  const cfg = loadConfig();

  if (IS_TEST_NOTIFY) {
    const sampleHit = {
      vendor: "联调测试",
      title: "CN2 GIA 高频守卫测试通知",
      price: "$49/年 (示例)",
      route: "洛杉矶 CN2 GIA (测试消息，非真实放货)",
      url: "https://status.bwgyhw.cn/?test=1&ok=1",
      detail: `测试时间 ${nowCn()}。收到此消息说明手机微信推送与桌面提醒均已打通！`,
    };
    const md = [
      `### 【测试】CN2 GIA 高频守卫推送联调`,
      `- **状态**：系统通道正常（本条为测试，非真实补货）`,
      `- **来源主机**：${IS_CI ? "GitHub Actions 云端守卫" : os.hostname()}`,
      `- **时间**：${nowCn()}`,
      `- **示例链接**：[查看实时库存页](${sampleHit.url})`,
    ].join("\n");
    const pushRes = await sendWeChatPush(cfg, "【测试】CN2 GIA 守卫微信推送已打通", md);
    logLine("TEST_NOTIFY => " + pushRes.join(" | "));
    // 测试模式只弹桌面 Toast 与响铃，不擅自弹无关浏览器页，除非显式传 --open
    triggerWindowsAlert([sampleHit], { ...cfg, openBrowserOnHit: ARGS.has("--open") });
    return;
  }

  const state = loadState();

  const [bwhHitsRaw, bwhStatusRes, dmitNewsFetch, dmitIncFetch, hmDmitFetch, hmBwgFetch, bwgNewsFetch] = await Promise.all([
    Promise.all(BWH_TARGETS.map(checkBwhCart)),
    fetchText("https://status.bwgyhw.cn/", 10000),
    fetchTelegramChannel("https://t.me/s/dmitnews", 8),
    fetchTelegramChannel("https://t.me/s/DMIT_INC", 8),
    fetchTelegramChannel("https://t.me/s/hostmonit?q=DMIT", 8),
    fetchTelegramChannel("https://t.me/s/hostmonit?q=BandwagonHost", 5),
    fetchTelegramChannel("https://t.me/s/banwagongnews", 5),
  ]);

  const dmitItems = dmitNewsFetch.items;
  const dmitIncItems = dmitIncFetch.items;
  const hmDmitItems = hmDmitFetch.items;
  const hmBwgItems = hmBwgFetch.items;
  const bwgNewsItems = bwgNewsFetch.items;

  const tgChannels = [
    ["dmitnews", dmitNewsFetch],
    ["dmitInc", dmitIncFetch],
    ["hmDmit", hmDmitFetch],
    ["hmBwg", hmBwgFetch],
    ["bwgNews", bwgNewsFetch],
  ];
  const tgRetriedCount = tgChannels.filter(([, x]) => x.retried).length;
  const tgFailedNames = tgChannels.filter(([, x]) => x.failed).map(([name]) => name);

  const updateMaxTs = (key, items) => {
    const maxTs = items.reduce((acc, x) => Math.max(acc, x.ts || 0), state.seenTgTimes[key] || 0);
    if (maxTs > 0) state.seenTgTimes[key] = maxTs;
  };

  // 首次本地初始化：将历史 Telegram 消息建基线，防止拿旧消息误报，但搬瓦工实时现货仍立即生效
  const tgHits = [];
  if (state.initialized || IS_CI) {
    tgHits.push(
      ...checkDmitNews(dmitItems, state, cfg),
      ...checkDmitNews(dmitIncItems, state, cfg, {
        channelKey: "dmit_inc",
        vendorLabel: "DMIT 官方主频道 (@DMIT_INC)",
        requireActionSignal: true,
      }),
      ...checkHostmonitDmit(hmDmitItems, state, cfg),
      ...checkHostmonitBwg(hmBwgItems, state, cfg),
      ...checkBwgNews(bwgNewsItems, state, cfg)
    );
  } else {
    logLine("INIT: 首次运行建立频道历史基线，后续仅针对新增放货消息触发提醒。");
  }

  updateMaxTs("dmitnews", dmitItems);
  updateMaxTs("dmit_inc", dmitIncItems);
  updateMaxTs("hostmonit_dmit", hmDmitItems);
  updateMaxTs("hostmonit_bwg", hmBwgItems);
  updateMaxTs("banwagongnews", bwgNewsItems);
  state.initialized = true;

  const bwhHits = [
    ...bwhHitsRaw.filter(Boolean),
    ...checkBwhStatusPage(bwhStatusRes.text, cfg.maxAnnualUsd),
  ];

  const allHits = [...bwhHits, ...tgHits];
  const dedupeMs = cfg.dedupeHours * 3600 * 1000;
  const now = Date.now();
  const freshHits = allHits.filter((h) => {
    const last = state.alerted[h.key] || 0;
    return now - last > dedupeMs;
  });

  if (freshHits.length === 0) {
    const diagParts = [];
    if (tgRetriedCount > 0) diagParts.push(`tgRetry=${tgRetriedCount}`);
    if (tgFailedNames.length > 0) diagParts.push(`tgEmpty=${tgFailedNames.join(",")}`);
    const diagSuffix = diagParts.length > 0 ? ` | ${diagParts.join(" | ")}` : "";
    logLine(
      `OK: 无符合预算(≤$${cfg.maxAnnualUsd}/年)现货 | 搬瓦工直扫=${BWH_TARGETS.length}项 | dmitnews=${dmitItems.length} | dmitInc=${dmitIncItems.length} | hmDmit=${hmDmitItems.length}${diagSuffix}`
    );
    saveState(state);
    return;
  }

  for (const h of freshHits) {
    state.alerted[h.key] = now;
  }
  saveState(state);

  const title = `【有货提醒】${freshHits[0].vendor}: ${freshHits[0].title}`;
  const mdLines = [
    `### 【CN2 GIA 有货提醒】(${nowCn()})`,
    `来源环境：${IS_CI ? "GitHub Actions 云端守卫" : `Windows 本地高频守卫 (${os.hostname()})`}`,
    "",
  ];
  for (const h of freshHits) {
    mdLines.push(
      `#### ${h.vendor} — ${h.title}`,
      `- **价格**：${h.price}`,
      `- **线路**：${h.route}`,
      `- **直达下单**：[点击立即下单](${h.url}) (${h.url})`,
      `- **说明**：${h.detail}`,
      ""
    );
  }
  mdLines.push("> ⚠️ 避坑红线：严禁误买 DMIT T1 国际线或 EB 移动线；搬瓦工限量版优惠码留空直接结账。");

  const pushRes = await sendWeChatPush(cfg, title, mdLines.join("\n"));
  triggerWindowsAlert(freshHits, cfg);
  logLine(`HIT(${freshHits.length}): ${freshHits.map((x) => x.title).join("; ")} | ${pushRes.join(" | ")}`);
}

export {
  loadConfig,
  fetchTelegramChannel,
  parseTelegram,
  extractAnnualUsd,
  checkBwhStatusPage,
  isFreshMessage,
  checkDmitNews,
  checkHostmonitDmit,
  checkHostmonitBwg,
  checkBwgNews,
};

const isDirectRun = (() => {
  if (!process.argv[1]) return false;
  const entry = path.resolve(process.argv[1]);
  const self = fileURLToPath(import.meta.url);
  return process.platform === "win32" ? entry.toLowerCase() === self.toLowerCase() : entry === self;
})();

function probeLocalPort(port = 7897, timeoutMs = 120) {
  return new Promise((resolve) => {
    const sock = net.createConnection({ host: "127.0.0.1", port });
    let settled = false;
    const done = (ok) => {
      if (settled) return;
      settled = true;
      sock.destroy();
      resolve(ok);
    };
    sock.setTimeout(timeoutMs);
    sock.once("connect", () => done(true));
    sock.once("timeout", () => done(false));
    sock.once("error", () => done(false));
  });
}

async function ensureLocalProxyForDirectRun() {
  if (
    IS_CI ||
    process.platform !== "win32" ||
    process.env.VPS_GUARD_PROXY_BOOTSTRAPPED === "1" ||
    process.env.NODE_USE_ENV_PROXY === "1" ||
    process.execArgv.includes("--use-env-proxy")
  ) {
    return false;
  }
  const localDefault = ["http", "://", "127.0.0.1", ":", "7897"].join("");
  const proxyUrl =
    process.env.HTTPS_PROXY ||
    process.env.HTTP_PROXY ||
    process.env.https_proxy ||
    process.env.http_proxy ||
    ((await probeLocalPort(7897, 120)) ? localDefault : "");
  if (!proxyUrl) return false;

  const child = spawnSync(process.execPath, ["--use-env-proxy", ...process.argv.slice(1)], {
    stdio: "inherit",
    windowsHide: true,
    env: {
      ...process.env,
      HTTP_PROXY: proxyUrl,
      HTTPS_PROXY: proxyUrl,
      NO_PROXY: process.env.NO_PROXY || "localhost,127.0.0.1,::1,.ts.net",
      VPS_GUARD_PROXY_BOOTSTRAPPED: "1",
    },
  });
  process.exitCode = child.status ?? 1;
  return true;
}

if (isDirectRun) {
  ensureLocalProxyForDirectRun()
    .then((reexeced) => {
      if (!reexeced) return main();
    })
    .catch((err) => {
      logLine(`FATAL: ${err.stack || err.message}`);
      process.exitCode = 1;
    });
}
