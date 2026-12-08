// Photo Wall - photos are stored in a GitHub repo (branch "photos"), no login for visitors.
const express = require("express");
const multer = require("multer");
const path = require("path");
const crypto = require("crypto");

const app = express();
app.set("trust proxy", 1); // Render sits behind a proxy; needed so rate limit is per visitor
const PORT = process.env.PORT || 3000;
const TOKEN = process.env.GITHUB_TOKEN;          // fine-grained token, Contents: read & write
const REPO = process.env.GITHUB_REPO;            // "username/repo"
const BRANCH = process.env.PHOTO_BRANCH || "photos";
const DIR = "photos";
const API = "https://api.github.com/repos/" + REPO;
const EXT = { "image/jpeg": ".jpg", "image/png": ".png", "image/webp": ".webp", "image/gif": ".gif" };

if (!TOKEN || !REPO) {
  console.error("Set GITHUB_TOKEN and GITHUB_REPO environment variables.");
  process.exit(1);
}

const gh = (url, opts = {}) =>
  fetch(url.startsWith("http") ? url : API + url, {
    ...opts,
    headers: {
      Authorization: "Bearer " + TOKEN,
      Accept: "application/vnd.github+json",
      "User-Agent": "photo-wall",
      ...(opts.headers || {}),
    },
  });

// Make sure the photos branch exists, so uploads never trigger a redeploy of main.
async function ensureBranch() {
  const ref = await gh("/git/ref/heads/" + BRANCH);
  if (ref.ok) return;
  const repo = await (await gh("")).json();
  if (!repo.default_branch) throw new Error("Cannot read repo. Check GITHUB_REPO and token access.");
  const base = await (await gh("/git/ref/heads/" + repo.default_branch)).json();
  const r = await gh("/git/refs", {
    method: "POST",
    body: JSON.stringify({ ref: "refs/heads/" + BRANCH, sha: base.object.sha }),
  });
  if (!r.ok) throw new Error("Cannot create branch: " + (await r.text()));
}
const ready = ensureBranch().catch((e) => console.error(e.message));

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024, files: 1 },
  fileFilter: (req, file, cb) =>
    cb(EXT[file.mimetype] ? null : new Error("Only JPG, PNG, WebP or GIF images"), !!EXT[file.mimetype]),
});

// 10 uploads per 10 minutes per IP
const hits = new Map();
function limit(req, res, next) {
  const now = Date.now();
  const recent = (hits.get(req.ip) || []).filter((t) => now - t < 600000);
  if (recent.length >= 10) return res.status(429).json({ error: "Too many uploads. Try again in a few minutes." });
  recent.push(now);
  hits.set(req.ip, recent);
  next();
}

const ID_RE = /^[a-z0-9-]{3,40}$/;
const FILE_RE = /^[\w.-]+\.(jpe?g|png|webp|gif)$/i;
const cache = new Map(); // folder id -> { at, list }

app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

// Create a folder: returns a private id. Anyone with the link can view and add photos.
app.post("/api/folders", limit, (req, res) => {
  const slug = String(req.body.name || "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 24);
  if (!slug) return res.status(400).json({ error: "Folder name is required (use letters or numbers)" });
  res.json({ id: slug + "-" + crypto.randomBytes(4).toString("hex") });
});

// Public list of every folder
let allCache = { at: 0, list: [] };
app.get("/api/folders", async (req, res) => {
  try {
    if (Date.now() - allCache.at < 15000) return res.json(allCache.list);
    await ready;
    const r = await gh(`/contents/${DIR}?ref=${BRANCH}`);
    if (r.status === 404) return res.json([]);
    if (!r.ok) throw new Error("GitHub " + r.status);
    const list = (await r.json()).filter((f) => f.type === "dir" && ID_RE.test(f.name)).map((f) => f.name).reverse().slice(0, 200);
    allCache = { at: Date.now(), list };
    res.json(list);
  } catch (e) {
    res.status(502).json({ error: "Could not load folders" });
  }
});

app.get("/api/folders/:id/photos", async (req, res) => {
  const id = req.params.id;
  if (!ID_RE.test(id)) return res.status(400).json({ error: "Bad folder link" });
  try {
    const c = cache.get(id);
    if (c && Date.now() - c.at < 10000) return res.json(c.list);
    await ready;
    const r = await gh(`/contents/${DIR}/${id}?ref=${BRANCH}`);
    if (r.status === 404) return res.json([]);
    if (!r.ok) throw new Error("GitHub " + r.status);
    const list = (await r.json())
      .map((f) => f.name).filter((n) => FILE_RE.test(n))
      .sort().reverse().slice(0, 300)
      .map((n) => ({ name: n, url: `/img/${id}/${n}` }));
    cache.set(id, { at: Date.now(), list });
    res.json(list);
  } catch (e) {
    res.status(502).json({ error: "Could not load photos" });
  }
});

app.get("/img/:id/:name", async (req, res) => {
  const { id, name } = req.params;
  if (!ID_RE.test(id) || !FILE_RE.test(name)) return res.sendStatus(404);
  try {
    const r = await gh(`/contents/${DIR}/${id}/${name}?ref=${BRANCH}`, { headers: { Accept: "application/vnd.github.raw" } });
    if (!r.ok) return res.sendStatus(404);
    res.set({ "Content-Type": r.headers.get("content-type") || "image/jpeg", "Cache-Control": "public, max-age=604800", "X-Content-Type-Options": "nosniff" });
    res.send(Buffer.from(await r.arrayBuffer()));
  } catch {
    res.sendStatus(502);
  }
});

app.post("/api/folders/:id/photos", limit, (req, res) => {
  const id = req.params.id;
  if (!ID_RE.test(id)) return res.status(400).json({ error: "Bad folder link" });
  upload.single("photo")(req, res, async (err) => {
    if (err) return res.status(400).json({ error: err.code === "LIMIT_FILE_SIZE" ? "Photo is over 5 MB" : err.message });
    if (!req.file) return res.status(400).json({ error: "Choose a photo first" });
    const name = Date.now() + "-" + crypto.randomBytes(4).toString("hex") + EXT[req.file.mimetype];
    try {
      await ready;
      const r = await gh(`/contents/${DIR}/${id}/${name}`, {
        method: "PUT",
        body: JSON.stringify({ message: `Add photo ${id}/${name}`, content: req.file.buffer.toString("base64"), branch: BRANCH }),
      });
      if (!r.ok) throw new Error("GitHub " + r.status + " " + (await r.text()));
      cache.delete(id);
      res.json({ name, url: `/img/${id}/${name}`, token: tokenFor(id, name) });
    } catch (e) {
      console.error(e.message);
      res.status(502).json({ error: "Could not save photo. Try again." });
    }
  });
});

// A delete token is made when a photo is uploaded; only that uploader's browser keeps it.
function tokenFor(id, name) {
  return crypto.createHmac("sha256", TOKEN).update(id + "/" + name).digest("hex").slice(0, 32);
}

app.delete("/api/folders/:id/photos/:name", async (req, res) => {
  const { id, name } = req.params;
  if (!ID_RE.test(id) || !FILE_RE.test(name)) return res.status(400).json({ error: "Bad request" });
  const given = Buffer.from(String(req.get("x-delete-token") || ""));
  const want = Buffer.from(tokenFor(id, name));
  if (given.length !== want.length || !crypto.timingSafeEqual(given, want))
    return res.status(403).json({ error: "You can only delete photos you uploaded" });
  try {
    await ready;
    const p = `/contents/${DIR}/${id}/${name}`;
    const g = await gh(`${p}?ref=${BRANCH}`);
    if (g.status === 404) return res.json({ ok: true });
    if (!g.ok) throw new Error("GitHub " + g.status);
    const { sha } = await g.json();
    const d = await gh(p, { method: "DELETE", body: JSON.stringify({ message: `Delete photo ${id}/${name}`, sha, branch: BRANCH }) });
    if (!d.ok) throw new Error("GitHub " + d.status);
    cache.delete(id);
    allCache.at = 0;
    res.json({ ok: true });
  } catch (e) {
    console.error(e.message);
    res.status(502).json({ error: "Could not delete photo. Try again." });
  }
});

app.listen(PORT, () => console.log("Photo Wall running on port " + PORT));
