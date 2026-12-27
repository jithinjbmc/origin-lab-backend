// Private grant tracker.
// The app, its data and its receipts live in a private GitHub repository. This
// router signs the owner in with GitHub, keeps the access token in an encrypted
// HttpOnly cookie (never exposed to page scripts), and proxies that one repository.
const express = require("express");
const crypto = require("crypto");
const path = require("path");

const CLIENT_ID = process.env.GITHUB_CLIENT_ID;
const CLIENT_SECRET = process.env.GITHUB_CLIENT_SECRET;
const ADMIN = (process.env.GRANTS_ADMIN || "jithinjbmc").toLowerCase();
const REPO = process.env.GRANTS_REPO || "jithinjbmc/grant-tracker";
const API = process.env.GITHUB_API_URL || "https://api.github.com";
const WEB = process.env.GITHUB_WEB_URL || "https://github.com";
const SECURE = process.env.GRANTS_INSECURE_COOKIE !== "1"; // only for local tests
const HOURS = 12;
const COOKIE = "grants_session";
const STATE_COOKIE = "grants_state";

const key = CLIENT_SECRET
  ? Buffer.from(crypto.hkdfSync("sha256", CLIENT_SECRET, "", "grants-session-v1", 32))
  : null;

function seal(data) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv("aes-256-gcm", key, iv);
  const body = Buffer.concat([c.update(JSON.stringify(data), "utf8"), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), body]).toString("base64url");
}
function unseal(text) {
  try {
    const b = Buffer.from(text, "base64url");
    const d = crypto.createDecipheriv("aes-256-gcm", key, b.subarray(0, 12));
    d.setAuthTag(b.subarray(12, 28));
    const s = JSON.parse(Buffer.concat([d.update(b.subarray(28)), d.final()]).toString("utf8"));
    return s.exp > Date.now() && s.login === ADMIN ? s : null;
  } catch (_) {
    return null;
  }
}

const gh = (token, url, opt = {}) =>
  fetch(API + url, {
    ...opt,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "origin-lab-grants",
      ...opt.headers,
    },
  });
const contents = (p) => `/repos/${REPO}/contents/${p.split("/").map(encodeURIComponent).join("/")}`;
const FILE = /^receipts\/\d{4}\/[A-Za-z0-9._-]{1,160}$/;
const TYPES = { ".pdf": "application/pdf", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif" };
const wrap = (fn) => (req, res) =>
  fn(req, res).catch((err) => {
    console.error("Grants error:", err.message);
    if (!res.headersSent) res.status(502).json({ error: "GitHub could not be reached." });
  });

/* ---------- sign-in: /auth/grants, returning to /auth/callback ----------
   GitHub accepts only the callback registered for the OAuth app, which the CMS
   login uses too. A "g." prefix on the state tells the two apart. */
const auth = express.Router();
const cookie = (extra) => ({ httpOnly: true, secure: SECURE, sameSite: "lax", ...extra });

auth.get("/grants", (req, res) => {
  if (!key) return res.status(503).send("Sign-in is not configured.");
  const state = "g." + crypto.randomBytes(24).toString("hex");
  res.cookie(STATE_COOKIE, state, cookie({ maxAge: 10 * 60 * 1000, path: "/auth/callback" }));
  const q = new URLSearchParams({
    client_id: CLIENT_ID,
    redirect_uri: `${SECURE ? "https" : "http"}://${req.get("host")}/auth/callback`,
    scope: "repo", // GitHub has no narrower OAuth scope for a private repository
    state,
    login: ADMIN,
    allow_signup: "false",
  });
  res.redirect(`${WEB}/login/oauth/authorize?${q}`);
});

auth.get("/callback", (req, res, next) => (String(req.query.state || "").startsWith("g.") ? next() : next("route")), wrap(async (req, res) => {
  const saved = String(req.cookies?.[STATE_COOKIE] || "");
  const given = String(req.query.state || "");
  res.clearCookie(STATE_COOKIE, cookie({ path: "/auth/callback" }));
  if (!key || !saved || saved.length !== given.length || !crypto.timingSafeEqual(Buffer.from(saved), Buffer.from(given)))
    return res.status(403).send("This sign-in link has expired. Please start again.");
  const r = await fetch(`${WEB}/login/oauth/access_token`, {
    method: "POST",
    headers: { Accept: "application/json", "Content-Type": "application/json" },
    body: JSON.stringify({ client_id: CLIENT_ID, client_secret: CLIENT_SECRET, code: String(req.query.code || "") }),
  });
  const token = (await r.json()).access_token;
  if (!token) return res.status(400).send("GitHub did not complete the sign-in. Please try again.");
  const u = await gh(token, "/user");
  const login = u.ok ? String((await u.json()).login || "").toLowerCase() : "";
  if (login !== ADMIN) return res.status(403).send("This GitHub account does not have access.");
  res.cookie(COOKIE, seal({ token, login, exp: Date.now() + HOURS * 3600e3 }), cookie({ maxAge: HOURS * 3600e3, path: "/grants" }));
  res.redirect("/grants");
}));

/* ---------- the app and its API: /grants ---------- */
const app = express.Router();
app.use((req, res, next) => {
  res.set({
    "Cache-Control": "no-store",
    "X-Robots-Tag": "noindex, nofollow, noarchive",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
    "Strict-Transport-Security": "max-age=31536000",
  });
  next();
});

// Public open-source libraries used to read PDFs and photos in the browser.
const mod = (p) => path.join(__dirname, "..", "node_modules", p);
const lib = { immutable: true, maxAge: "30d", index: false };
app.use("/lib", (req, res, next) => { res.removeHeader("Cache-Control"); next(); });
app.use("/lib/core", express.static(mod("tesseract.js-core"), lib));
app.use("/lib/lang", express.static(mod("@tesseract.js-data/eng/4.0.0_best_int"), lib));
for (const f of ["pdf.min.mjs", "pdf.worker.min.mjs"]) app.get("/lib/" + f, (req, res) => res.type("text/javascript").sendFile(mod("pdfjs-dist/legacy/build/" + f), lib));
for (const f of ["tesseract.min.js", "worker.min.js"]) app.get("/lib/" + f, (req, res) => res.sendFile(mod("tesseract.js/dist/" + f), lib));

app.use((req, res, next) => {
  req.session = key && unseal(String(req.cookies?.[COOKIE] || ""));
  if (req.session) {
    // A cross-site page can neither set this header nor match the origin.
    if (req.method !== "GET" && req.method !== "HEAD") {
      const origin = req.get("origin");
      if (req.get("x-grant-app") !== "1" || (origin && new URL(origin).host !== req.get("host"))) return res.status(403).json({ error: "Request refused." });
    }
    return next();
  }
  if (req.path.startsWith("/api") || req.method !== "GET") return res.status(401).json({ error: "Please sign in." });
  res.redirect("/auth/grants");
});

app.get("/", wrap(async (req, res) => {
  const r = await gh(req.session.token, contents("app/index.html"), { headers: { Accept: "application/vnd.github.raw+json" } });
  if (r.status === 401) { res.clearCookie(COOKIE, cookie({ path: "/grants" })); return res.redirect("/auth/grants"); }
  if (!r.ok) return res.status(502).send("The tracker could not be loaded from GitHub. Please try again.");
  const nonce = crypto.randomBytes(16).toString("base64");
  res.set("Content-Security-Policy", `default-src 'none'; script-src 'nonce-${nonce}' 'self' 'wasm-unsafe-eval'; worker-src 'self' blob:; style-src 'unsafe-inline'; img-src 'self' blob: data:; connect-src 'self' data: blob:; form-action 'none'; base-uri 'none'; frame-ancestors 'none'`);
  res.type("html").send((await r.text()).replaceAll("__NONCE__", nonce));
}));

app.get("/api/state", wrap(async (req, res) => {
  const r = await gh(req.session.token, contents("data/state.json"), { headers: { Accept: "application/vnd.github.object+json" } });
  if (r.status === 401) return res.status(401).json({ error: "Please sign in." });
  if (!r.ok) return res.status(502).json({ error: "The records could not be read." });
  const f = await r.json();
  let text = f.encoding === "base64" ? Buffer.from(f.content, "base64").toString("utf8") : "";
  if (!text) { // over 1 MB the API leaves the content out; read that exact blob instead
    const b = await gh(req.session.token, `/repos/${REPO}/git/blobs/${f.sha}`, { headers: { Accept: "application/vnd.github.raw+json" } });
    if (!b.ok) return res.status(502).json({ error: "The records could not be read." });
    text = await b.text();
  }
  res.json({ state: JSON.parse(text), sha: f.sha });
}));

app.put("/api/state", express.json({ limit: "5mb" }), wrap(async (req, res) => {
  const { state, sha } = req.body || {};
  if (!state || !Array.isArray(state.grants) || !state.grants.length || !Array.isArray(state.entries) || !/^[0-9a-f]{40,64}$/.test(sha || "")) return res.status(400).json({ error: "Invalid records." });
  const r = await gh(req.session.token, contents("data/state.json"), {
    method: "PUT",
    body: JSON.stringify({ message: "Update grant records", sha, content: Buffer.from(JSON.stringify(state, null, 1)).toString("base64") }),
  });
  if (r.status === 409 || r.status === 422) return res.status(409).json({ error: "The records changed elsewhere." });
  if (r.status === 401) return res.status(401).json({ error: "Please sign in." });
  if (!r.ok) return res.status(502).json({ error: "The records could not be saved." });
  res.json({ sha: (await r.json()).content.sha });
}));

app.put("/api/file", express.raw({ type: () => true, limit: "11mb" }), wrap(async (req, res) => {
  if (!Buffer.isBuffer(req.body) || !req.body.length) return res.status(400).json({ error: "Empty file." });
  const safe = String(req.query.name || "document").normalize("NFKD").replace(/[^A-Za-z0-9._-]+/g, "-").replace(/\.{2,}/g, ".").replace(/^[-.]+/, "").slice(-100) || "document";
  const p = `receipts/${new Date().getFullYear()}/${crypto.randomBytes(6).toString("hex")}-${safe}`;
  const r = await gh(req.session.token, contents(p), { method: "PUT", body: JSON.stringify({ message: "Add document", content: req.body.toString("base64") }) });
  if (r.status === 401) return res.status(401).json({ error: "Please sign in." });
  if (!r.ok) return res.status(502).json({ error: "The document could not be saved." });
  res.json({ path: p });
}));

app.get("/api/file", wrap(async (req, res) => {
  const p = String(req.query.path || "");
  if (!FILE.test(p)) return res.status(400).json({ error: "Invalid path." });
  const r = await gh(req.session.token, contents(p), { headers: { Accept: "application/vnd.github.raw+json" } });
  if (!r.ok) return res.status(r.status === 404 ? 404 : 502).send("The document could not be opened.");
  const type = TYPES[path.extname(p).toLowerCase()];
  res.set("Content-Type", type || "application/octet-stream");
  res.set("Content-Disposition", `${type ? "inline" : "attachment"}; filename="${path.basename(p).replace(/^[0-9a-f]+-/, "")}"`);
  res.send(Buffer.from(await r.arrayBuffer()));
}));

app.delete("/api/file", wrap(async (req, res) => {
  const p = String(req.query.path || "");
  if (!FILE.test(p)) return res.status(400).json({ error: "Invalid path." });
  const m = await gh(req.session.token, contents(p), { headers: { Accept: "application/vnd.github.object+json" } });
  if (m.status === 404) return res.json({ ok: true });
  if (!m.ok) return res.status(502).json({ error: "The document could not be removed." });
  const r = await gh(req.session.token, contents(p), { method: "DELETE", body: JSON.stringify({ message: "Remove document", sha: (await m.json()).sha }) });
  res.status(r.ok ? 200 : 502).json({ ok: r.ok });
}));

// INR for one unit of a currency on a day. European Central Bank reference rates
// first, then an open dataset that also covers currencies such as AED and KWD.
const FX = process.env.GRANTS_RATE_URL || "https://api.frankfurter.dev/v1";
const FX2 = process.env.GRANTS_RATE_URL2 || "https://cdn.jsdelivr.net/npm/@fawazahmed0/currency-api";
const rates = new Map();
app.get("/api/rate", async (req, res) => {
  const c = String(req.query.c || ""), d = String(req.query.d || "");
  if (!/^[A-Z]{3}$/.test(c) || !/^20\d\d-\d\d-\d\d$/.test(d)) return res.status(400).json({ error: "Invalid currency or date." });
  const id = c + d, l = c.toLowerCase();
  const get = async (url, pick) => {
    const r = await fetch(url, { signal: AbortSignal.timeout(8000) });
    const v = r.ok ? pick(await r.json()) : 0;
    if (!(v > 0)) throw new Error("no rate");
    return v;
  };
  try {
    if (!rates.has(id)) {
      const rate = await get(`${FX}/${d}?base=${c}&symbols=INR`, (j) => j.rates?.INR).catch(() => get(`${FX2}@${d}/v1/currencies/${l}.json`, (j) => j[l]?.inr));
      if (rates.size > 2000) rates.clear();
      rates.set(id, rate);
    }
    res.json({ rate: rates.get(id) });
  } catch (_) {
    res.status(502).json({ error: "The exchange rate could not be found." });
  }
});

app.post("/logout", (req, res) => { res.clearCookie(COOKIE, cookie({ path: "/grants" })); res.json({ ok: true }); });

module.exports = { auth, app };
