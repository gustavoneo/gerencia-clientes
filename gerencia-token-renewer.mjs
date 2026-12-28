// UpLIST · Renovação automática do token do Gerencia Clientes (v1.0.4)
// Serviço independente Gerencia Clientes: Patchright + Xvfb + proxy BR.
// Fluxo: pergunta ao UpLIST quando o token atual vence; faltando menos de RENEW_BEFORE_HOURS,
// testa a conexão com o proxy, abre uma ponte local (o Chrome nunca se autentica no proxy), faz login no painel com navegador real, captura o "Authorization: Bearer"
// da primeira chamada /api/ e envia ao UpLIST, que testa no fornecedor antes de salvar.
// A verificação da Cloudflare é aguardada de forma passiva; se não liberar sozinha em alguns segundos,
// clica na caixinha (mesmo comportamento do Sigma Relay). Se ainda assim não liberar, para, avisa no ntfy
// (via UpLIST) e só tenta de novo depois de RETRY_AFTER_HOURS.
import { chromium } from "patchright";
import { mkdir } from "node:fs/promises";
import http from "node:http";
import net from "node:net";

const env = (k, d) => process.env[k] ?? d;
const PANEL = "https://painel.gerenciaclientes.com.br";
const LOGIN_URL = `${PANEL}/login`;
const UPLIST_URL = env("UPLIST_RENEW_URL", "https://uplist.site/api/public/gerencia-token");
const SECRET = env("UPLIST_RENEW_SECRET");
const USER = env("GERENCIA_USER");
const PASS = env("GERENCIA_PASS");
const PROFILE_DIR = env("GERENCIA_PROFILE_DIR", "/data/gerencia-profile");
const CHECK_EVERY_MIN = Number(env("GERENCIA_CHECK_EVERY_MIN", "60"));
const RENEW_BEFORE_HOURS = Number(env("GERENCIA_RENEW_BEFORE_HOURS", "36"));
const RETRY_AFTER_HOURS = Number(env("GERENCIA_RETRY_AFTER_HOURS", "6"));
const RAW_PROXY = String(env("GERENCIA_PROXY_URL", env("PROXY_URL", "")) ?? ""); // aceita URL http com usuario e senha, ou host:porta:usuario:senha
const PASSIVE_WAIT_MS = Number(env("GERENCIA_TURNSTILE_PASSIVE_MS", "6000"));

const log = (...a) => console.log(new Date().toISOString(), "[gerencia-renewer]", ...a);
let lastFailureAt = 0;
let running = false;

function jwtDates(token) {
  try {
    const p = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf8"));
    return typeof p.exp === "number" && typeof p.iat === "number" ? { iat: p.iat * 1000, exp: p.exp * 1000 } : null;
  } catch { return null; }
}

async function uplist(body) {
  const r = await fetch(UPLIST_URL, {
    method: "POST", redirect: "manual", signal: AbortSignal.timeout(30000),
    headers: { Authorization: `Bearer ${SECRET}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await r.json().catch(() => ({}));
  return { status: r.status, data };
}

/** Mesmo leitor de proxy do Sigma Relay: limpa espaços/aspas e aceita host:porta:usuario:senha. */
export function parseProxyConfig(raw) {
  const cleaned = String(raw ?? "").trim().replace(/^["']+|["']+$/g, "").trim();
  if (!cleaned) return null;
  let normalized = cleaned;
  if (!/^(https?|socks5h?):\/\//i.test(normalized)) {
    const four = normalized.match(/^([^:/\s]+):(\d{2,5}):([^:\s]+):([^\s]+)$/);
    if (four) {
      const [, host, port, user, pass] = four;
      normalized = `http://${encodeURIComponent(user)}:${encodeURIComponent(pass)}@${host}:${port}`;
    } else if (/^[^:/\s]+:\d{2,5}$/.test(normalized)) normalized = `http://${normalized}`;
  }
  try {
    const u = new URL(normalized);
    const scheme = u.protocol === "socks5h:" ? "socks5:" : u.protocol;
    const username = u.username ? decodeURIComponent(u.username) : undefined;
    const password = u.password ? decodeURIComponent(u.password) : undefined;
    return { server: `${scheme}//${u.hostname}${u.port ? `:${u.port}` : ""}`, ...(username ? { username } : {}), ...(password ? { password } : {}) };
  } catch { return undefined; } // undefined = formato inválido
}
const PROXY_CONFIG = parseProxyConfig(RAW_PROXY);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Testa o túnel HTTP CONNECT do proxy antes de abrir o Chrome (registra só o código HTTP, sem credenciais). */
export function probeProxy(cfg, target = "painel.gerenciaclientes.com.br:443", timeoutMs = 10000) {
  if (!cfg) return Promise.resolve({ skipped: true, reason: "sem_proxy" });
  let u;
  try { u = new URL(cfg.server); } catch { return Promise.resolve({ error: "url_invalida" }); }
  if (u.protocol !== "http:") return Promise.resolve({ skipped: true, reason: u.protocol });
  return new Promise((resolve) => {
    let settled = false;
    const finish = (out) => { if (!settled) { settled = true; resolve(out); } };
    const headers = { Host: target };
    if (cfg.username || cfg.password) {
      headers["Proxy-Authorization"] = `Basic ${Buffer.from(`${cfg.username ?? ""}:${cfg.password ?? ""}`).toString("base64")}`;
    }
    const req = http.request({ host: u.hostname, port: Number(u.port || 80), method: "CONNECT", path: target, headers });
    req.setTimeout(timeoutMs, () => { req.destroy(); finish({ error: "timeout" }); });
    req.on("connect", (res, socket) => { socket.destroy(); finish({ status: res.statusCode ?? 0 }); });
    req.on("response", (res) => { res.resume(); req.destroy(); finish({ status: res.statusCode ?? 0 }); });
    req.on("error", (err) => finish({ error: err?.code || err?.name || "erro" }));
    req.end();
  });
}

/**
 * Ponte local: o Chrome fala com 127.0.0.1 sem senha e a ponte se autentica no proxy BR em cada conexão.
 * Assim o Chrome nunca recebe um pedido de senha do proxy (causa do ERR_INVALID_AUTH_CREDENTIALS).
 */
export function startProxyBridge(cfg, onRefused = () => {}) {
  const up = new URL(cfg.server);
  const upHost = up.hostname, upPort = Number(up.port || 80);
  const auth = cfg.username || cfg.password
    ? `Basic ${Buffer.from(`${cfg.username ?? ""}:${cfg.password ?? ""}`).toString("base64")}` : null;
  const server = http.createServer((req, res) => { // páginas http simples
    const headers = { ...req.headers };
    delete headers["proxy-connection"];
    if (auth) headers["proxy-authorization"] = auth;
    const out = http.request({ host: upHost, port: upPort, method: req.method, path: req.url, headers }, (r) => {
      if (r.statusCode === 407) { onRefused(407); r.resume(); res.writeHead(502); res.end(); return; }
      res.writeHead(r.statusCode ?? 502, r.headers); r.pipe(res);
    });
    out.on("error", () => { if (!res.headersSent) res.writeHead(502); res.end(); });
    req.pipe(out);
  });
  server.on("connect", (req, client, head) => { // https: túnel
    const target = String(req.url ?? "");
    if (!/^[A-Za-z0-9.\-\[\]:]+:\d{1,5}$/.test(target)) { client.end("HTTP/1.1 400 Bad Request\r\n\r\n"); return; }
    const upstream = net.connect(upPort, upHost);
    let buf = Buffer.alloc(0), open = false;
    const fail = () => { if (!open) client.end("HTTP/1.1 502 Bad Gateway\r\n\r\n"); else client.destroy(); upstream.destroy(); };
    upstream.setTimeout(30000, fail);
    upstream.on("error", fail);
    client.on("error", () => upstream.destroy());
    client.on("close", () => upstream.destroy());
    upstream.on("close", () => { if (!open) fail(); else client.destroy(); });
    upstream.on("connect", () => {
      upstream.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n${auth ? `Proxy-Authorization: ${auth}\r\n` : ""}Proxy-Connection: keep-alive\r\n\r\n`);
    });
    const onData = (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      const end = buf.indexOf("\r\n\r\n");
      if (end < 0) { if (buf.length > 16384) fail(); return; }
      upstream.off("data", onData);
      const code = Number(/^HTTP\/\d\.\d\s+(\d{3})/.exec(buf.subarray(0, end).toString("latin1"))?.[1] ?? 0);
      if (code !== 200) { onRefused(code); fail(); return; } // nunca repassa 407 ao Chrome
      open = true;
      upstream.setTimeout(0);
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      const rest = buf.subarray(end + 4);
      if (rest.length) client.write(rest);
      if (head?.length) upstream.write(head);
      upstream.pipe(client); client.pipe(upstream);
    };
    upstream.on("data", onData);
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({ server: `http://127.0.0.1:${port}`, close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(() => r()); }) });
    });
  });
}

/** Abre a página e, se o proxy recusar momentaneamente, aguarda alguns segundos e tenta mais uma vez. */
export async function gotoWithProxyRetry(page, url, retryDelayMs = 4000) {
  try {
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: 60000 });
  } catch (e) {
    if (!/ERR_INVALID_AUTH_CREDENTIALS|ERR_TUNNEL_CONNECTION_FAILED|ERR_PROXY_CONNECTION_FAILED/.test(String(e?.message ?? ""))) throw e;
    log(`proxy recusou momentaneamente, aguardando ${Math.round(retryDelayMs / 1000)}s para tentar de novo...`);
    await sleep(retryDelayMs);
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: 60000 });
  }
}

/** Clica na caixinha da Cloudflare (iframe ou contêiner), igual ao Sigma Relay. */
async function tryClickTurnstileWidget(p) {
  const clickBox = async (box) => {
    if (!box || box.width <= 20 || box.height <= 20) return false;
    await p.mouse.move(box.x + 28, box.y + box.height / 2, { steps: 10 }).catch(() => {});
    await sleep(220);
    await p.mouse.click(box.x + 28, box.y + box.height / 2).catch(() => {});
    return true;
  };
  try {
    for (const frame of p.frames()) {
      const url = frame.url() || "";
      if (url.includes("challenges.cloudflare.com") || url.includes("turnstile")) {
        const box = await frame.frameElement().then((el) => el.boundingBox()).catch(() => null);
        if (await clickBox(box)) return true;
      }
    }
    const widget = p.locator('.cf-turnstile, [data-sitekey], [id*="turnstile" i], [class*="turnstile" i]').first();
    if ((await widget.count()) > 0 && await clickBox(await widget.boundingBox().catch(() => null))) return true;
  } catch { /* ignora */ }
  return false;
}
/** Espera `done()`; passado o tempo passivo, clica na caixinha a cada ~4,5s até o prazo. */
async function waitWithTurnstile(p, done, maxMs) {
  const start = Date.now();
  let lastClickAt = 0, clicks = 0;
  while (Date.now() - start < maxMs) {
    if (await done()) return { ok: true, clicks };
    if (Date.now() - start > PASSIVE_WAIT_MS && Date.now() - lastClickAt > 4500) {
      if (await tryClickTurnstileWidget(p)) { lastClickAt = Date.now(); clicks++; }
    }
    await sleep(1000);
  }
  return { ok: await done(), clicks };
}

/** Abre o Chrome como o Sigma Relay: Chrome real no Xvfb, depois Chromium, depois sem tela. */
async function launchBrowser(proxy, label) {
  const base = {
    ...(proxy ? { proxy } : {}),
    locale: "pt-BR", timezoneId: "America/Sao_Paulo", viewport: null,
    args: ["--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage", "--window-size=1366,768", "--lang=pt-BR"],
  };
  const tries = [["chrome-xvfb", { channel: "chrome", headless: false }], ["chromium-xvfb", { headless: false }], ["headless", { headless: true }]];
  let lastErr;
  for (const [mode, extra] of tries) {
    try {
      const ctx = await chromium.launchPersistentContext(PROFILE_DIR, { ...base, ...extra });
      log(`navegador aberto (${mode}, ${label})`);
      return ctx;
    } catch (e) { lastErr = e; log(`modo ${mode} indisponível, tentando o próximo`); }
  }
  throw lastErr;
}

/** Resumo seguro da tela (sem senha, token ou proxy) para entender onde o login parou. */
async function describePage(page) {
  try {
    const u = new URL(page.url());
    const info = await page.evaluate(() => ({
      titulo: document.title.slice(0, 80),
      senha: Boolean(document.querySelector('input[type="password"]')),
      turnstile: Boolean(document.querySelector('[name="cf-turnstile-response"]')),
      texto: (document.body?.innerText ?? "").replace(/\s+/g, " ").slice(0, 160),
    }));
    return `pagina=${u.host}${u.pathname} titulo="${info.titulo}" campoSenha=${info.senha} turnstile=${info.turnstile} texto="${info.texto}"`;
  } catch { return "pagina=indisponivel"; }
}
const cloudflareWall = (page) => page.title().then((t) => /just a moment|um momento|attention required|verifica/i.test(t)).catch(() => false);

/** Faz login e devolve um token emitido agora (iat recente), ou um código de falha. */
async function captureFreshToken() {
  await mkdir(PROFILE_DIR, { recursive: true });
  if (PROXY_CONFIG) {
    const probe = await probeProxy(PROXY_CONFIG);
    if (typeof probe.status === "number") {
      const note = probe.status === 200 ? " (ok)" : probe.status === 407 ? " (autenticação recusada pelo proxy)" : "";
      log(`teste proxy: HTTP ${probe.status}${note}`);
    } else if (probe.error) log(`teste proxy: falha (${probe.error})`);
    else if (probe.skipped) log(`teste proxy: ignorado (${probe.reason})`);
    await sleep(500);
  }

  // Proxy http com senha: usa a ponte local. Outros casos seguem direto, como antes.
  let bridge = null;
  let refusedLogged = false;
  if (PROXY_CONFIG?.server.startsWith("http://")) {
    try {
      bridge = await startProxyBridge(PROXY_CONFIG, (code) => {
        if (!refusedLogged) { refusedLogged = true; log(`proxy recusou uma conexão: HTTP ${code}`); }
      });
    } catch { log("ponte local indisponível, usando o proxy direto no navegador"); }
  }
  const browserProxy = bridge ? { server: bridge.server } : PROXY_CONFIG;
  const label = !PROXY_CONFIG ? "conexão direta" : bridge ? `proxy ${PROXY_CONFIG.server} via ponte local` : `proxy ${PROXY_CONFIG.server}`;

  const startedAt = Date.now();
  let ctx;
  try { ctx = await launchBrowser(browserProxy, label); }
  catch (e) { await bridge?.close().catch(() => {}); log("navegador não abriu:", e?.name ?? "erro"); return { error: "sem_token" }; }
  let fresh = null;
  const onRequest = (req) => {
    if (fresh || !req.url().startsWith(`${PANEL}/api/`)) return;
    const auth = req.headers()["authorization"] ?? "";
    const m = /^Bearer\s+([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/.exec(auth);
    const d = m && jwtDates(m[1]);
    if (d && d.iat >= startedAt - 60_000) fresh = m[1]; // só aceita token emitido neste login
  };
  ctx.on("request", onRequest);
  let step = "abrir_login";
  let page = null;
  let safeToDescribe = true; // depois de entrar, a tela pode ter dados do painel: não registra texto
  try {
    page = ctx.pages()[0] ?? await ctx.newPage();
    // Abre /login uma única vez; só recarrega se uma sessão antiga tiver levado para dentro do painel.
    await gotoWithProxyRetry(page, LOGIN_URL);
    step = "limpar_sessao";
    const hadSession = await page.evaluate(() => {
      try {
        const had = localStorage.length > 0 || sessionStorage.length > 0;
        if (had) { localStorage.clear(); sessionStorage.clear(); }
        return had;
      } catch { return false; }
    }).catch(() => false);
    const onLoginPath = (() => { try { return new URL(page.url()).pathname.startsWith("/login"); } catch { return false; } })();
    if (hadSession && !onLoginPath) {
      await sleep(1500);
      await gotoWithProxyRetry(page, LOGIN_URL);
    }

    // Tela de espera da Cloudflare antes do painel: aguarda e, se não liberar sozinha, clica na caixinha.
    step = "aguardar_cloudflare";
    const wall = await waitWithTurnstile(page, async () => !(await cloudflareWall(page)), 60000);
    if (!wall.ok) { log("parou em", step, `cliques=${wall.clicks}`, await describePage(page)); return { error: "turnstile" }; }

    step = "campo_senha";
    const pass = page.locator('#senha, input[type="password"]').first();
    await pass.waitFor({ state: "visible", timeout: 45000 });
    step = "preencher";
    const user = page.locator('input[autocomplete="username"], input[type="email"], input[name*="user" i], input[name*="email" i], input[type="text"]').first();
    await user.fill(USER);
    await pass.fill(PASS);

    // O botão Entrar só destrava quando a Cloudflare libera: espera passiva e, se preciso, clique na caixinha.
    step = "aguardar_turnstile";
    const submit = page.locator('button[type="submit"]').first();
    const released = () => page.evaluate(() => {
      const el = document.querySelector('[name="cf-turnstile-response"]');
      const btn = document.querySelector('button[type="submit"]');
      const tokenOk = el instanceof HTMLInputElement && el.value.length > 20;
      return (!el || tokenOk) && btn instanceof HTMLButtonElement && !btn.disabled;
    }).catch(() => false);
    const ts = await waitWithTurnstile(page, released, 90000);
    if (!ts.ok) { log("parou em", step, `cliques=${ts.clicks}`, await describePage(page)); return { error: "turnstile" }; }
    if (ts.clicks) log(`verificação liberada após ${ts.clicks} clique(s)`);

    step = "entrar";
    safeToDescribe = false;
    await submit.click({ timeout: 10000 });

    step = "aguardar_token";
    const deadline = Date.now() + 45000;
    while (!fresh && Date.now() < deadline) await page.waitForTimeout(500);
    if (fresh) return { token: fresh };
    const stillOnLogin = await pass.isVisible().catch(() => false);
    log("parou em", step, stillOnLogin ? "ainda na tela de login (usuário/senha recusados?)" : `pagina=${new URL(page.url()).pathname}`);
    return { error: stillOnLogin ? "login" : "sem_token" };
  } catch (e) {
    const firstLine = String(e?.message ?? "").split("\n")[0].replace(/\/\/[^@\s/]*@/g, "//***@").slice(0, 160);
    log("falha no navegador:", e?.name ?? "erro", "etapa=" + step, firstLine);
    if (page && safeToDescribe) log("tela:", await describePage(page));
    return { error: "sem_token" };
  } finally {
    ctx.off("request", onRequest);
    await ctx.close().catch(() => {});
    await bridge?.close().catch(() => {});
  }
}

async function cycle(force = false) {
  if (running) return;
  running = true;
  try {
    if (!force && lastFailureAt && Date.now() - lastFailureAt < RETRY_AFTER_HOURS * 3600_000) return;
    const status = await uplist({ action: "status" });
    if (status.status !== 200) { lastFailureAt = Date.now(); log("UpLIST respondeu", status.status, "ao consultar o status"); return; }
    const exp = status.data.expiresAt ? Date.parse(status.data.expiresAt) : 0;
    const hoursLeft = (exp - Date.now()) / 3600_000;
    if (!force && exp && hoursLeft > RENEW_BEFORE_HOURS) { log(`token ok, vence em ${hoursLeft.toFixed(1)}h`); return; }

    log("renovando token...");
    const got = await captureFreshToken();
    if (!got.token) {
      lastFailureAt = Date.now();
      log("renovação falhou:", got.error);
      await uplist({ action: "failure", reason: got.error }).catch(() => {});
      return;
    }
    const sent = await uplist({ action: "token", token: got.token });
    if (sent.status === 200 && sent.data.ok) { lastFailureAt = 0; log("token renovado, vence em", sent.data.expiresAt); }
    else { lastFailureAt = Date.now(); log("UpLIST recusou o token:", sent.status, sent.data.error ?? ""); }
  } catch (e) {
    lastFailureAt = Date.now();
    log("erro no ciclo:", e?.name ?? "erro");
  } finally { running = false; }
}

function configOk() {
  if (!SECRET || SECRET.length < 32 || !USER || !PASS) { log("desligado: defina UPLIST_RENEW_SECRET (32+ caracteres), GERENCIA_USER e GERENCIA_PASS"); return false; }
  if (PROXY_CONFIG === undefined) { log("GERENCIA_PROXY_URL em formato inválido: use host:porta:usuario:senha ou http://usuario:senha@host:porta"); return false; }
  for (const n of [CHECK_EVERY_MIN, RENEW_BEFORE_HOURS, RETRY_AFTER_HOURS, PASSIVE_WAIT_MS]) if (!Number.isFinite(n) || n < 1) { log("intervalo inválido"); return false; }
  const u = new URL(UPLIST_URL);
  if (u.protocol !== "https:" || u.username || u.password || u.pathname !== "/api/public/gerencia-token") { log("endereço de renovação inválido"); return false; }
  return true;
}
export function startGerenciaRenewer() {
  if (!configOk()) { process.exitCode = 1; return; }
  log(`ligado (v1.0.4): confere a cada ${CHECK_EVERY_MIN} min, renova faltando ${RENEW_BEFORE_HOURS}h, ${PROXY_CONFIG ? `proxy ${PROXY_CONFIG.server}` : "sem proxy"}`);
  setTimeout(() => cycle(), 15000);
  setInterval(() => cycle(), CHECK_EVERY_MIN * 60_000);
}
export const renewGerenciaNow = () => configOk() ? cycle(true) : Promise.reject(new Error("Configuração incompleta"));

// Execução direta: `node gerencia-token-renewer.mjs` (container próprio) ou `--once` para testar.
if (import.meta.url === `file://${process.argv[1]}`) {
  if (process.argv.includes("--once")) renewGerenciaNow().then(() => process.exit(lastFailureAt ? 1 : 0)).catch(() => process.exit(1));
  else startGerenciaRenewer();
}
