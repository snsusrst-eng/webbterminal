// Webbterminal för Replit – ingen npm install behövs.
// Sätt hemligheten APP_PASSWORD i Replit (Tools -> Secrets).
// Valfritt:
//   ALLOWED_COMMANDS = "whoami,date,ls,..."  (kommaseparerad lista)
//   ALLOW_ANY = "true"  (tillåter VILKET kommando som helst – farligt, använd bara om du vet vad du gör)

const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { execFile, exec } = require("child_process");

const PORT = process.env.PORT || 3000;
const PASSWORD = process.env.APP_PASSWORD;
const ALLOW_ANY = process.env.ALLOW_ANY === "true";
const ALLOWED = (process.env.ALLOWED_COMMANDS ||
  "whoami,date,uptime,uname,pwd,ls,echo,df,free,hostname")
  .split(",").map(s => s.trim()).filter(Boolean);

// --- Delningslänkar: en fil blir nedladdningsbar en gång, eller i max 60 s ---
const SHARE_DIR = path.join(__dirname, "shared");
fs.mkdirSync(SHARE_DIR, { recursive: true });
const SHARE_TTL_MS = 60 * 1000;      // hur länge länken är aktiv
const SHARE_KEEP_MS = 5 * 60 * 1000; // hur länge statusen (borttagen) finns kvar att fråga om
const shares = new Map(); // token -> { type: "file"|"text", filePath/content, name, createdAt, state, endedAt }

function sweepShares() {
  const now = Date.now();
  for (const [token, entry] of shares) {
    if (entry.state === "active" && now - entry.createdAt > SHARE_TTL_MS) {
      entry.state = "expired";
      entry.endedAt = now;
    }
    if (entry.state !== "active" && now - entry.endedAt > SHARE_KEEP_MS) {
      shares.delete(token);
    }
  }
}
setInterval(sweepShares, 5000);

if (!PASSWORD) {
  console.error("FEL: Sätt hemligheten APP_PASSWORD i Replit (Tools -> Secrets) och starta om.");
  process.exit(1);
}

function passwordOk(input) {
  const a = crypto.createHash("sha256").update(String(input || "")).digest();
  const b = crypto.createHash("sha256").update(PASSWORD).digest();
  return crypto.timingSafeEqual(a, b);
}

// Enkel begränsning av felaktiga inloggningsförsök per IP
const fails = new Map();
function blocked(ip) {
  const now = Date.now();
  const list = (fails.get(ip) || []).filter(t => now - t < 60000);
  fails.set(ip, list);
  return list.length >= 10;
}
function recordFail(ip) {
  const list = fails.get(ip) || [];
  list.push(Date.now());
  fails.set(ip, list);
}

function readJson(req, res, cb) {
  let body = "";
  req.on("data", c => {
    body += c;
    if (body.length > 10000) { req.destroy(); }
  });
  req.on("end", () => {
    try { cb(JSON.parse(body || "{}")); }
    catch { res.writeHead(400); res.end(JSON.stringify({ error: "Ogiltig JSON" })); }
  });
}

function send(res, code, obj) {
  res.writeHead(code, { "Content-Type": "application/json" });
  res.end(JSON.stringify(obj));
}

const HTML = `<!DOCTYPE html>
<html lang="sv">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Kommandotolken</title>
<style>
  html, body { margin: 0; height: 100%; background: #1e1e1e; font-family: Consolas, "Lucida Console", monospace; }
  .window { display: flex; flex-direction: column; height: 100%; max-width: 1000px; margin: 0 auto; border: 1px solid #555; background: #0c0c0c; }
  .titlebar { background: #fff; color: #000; padding: 6px 10px; font-family: "Segoe UI", Arial, sans-serif; font-size: 13px; display: flex; justify-content: space-between; }
  .titlebar span:last-child { letter-spacing: 12px; }
  #screen { flex: 1; overflow-y: auto; padding: 8px; color: #cccccc; font-size: 15px; white-space: pre-wrap; word-break: break-word; }
  .err { color: #e74856; }
  .line { display: flex; }
  #prompt { white-space: pre; }
  #cmd { flex: 1; background: transparent; border: none; outline: none; color: #cccccc; font: inherit; caret-color: #cccccc; }
</style>
</head>
<body>
<div class="window">
  <div class="titlebar"><span>C:\\Windows\\System32\\cmd.exe</span><span>- □ ×</span></div>
  <div id="screen"></div>
</div>
<script>
  var screen = document.getElementById("screen");
  var pw = null, history = [], hpos = 0;
  var promptEl, cmdEl;

  function print(text, cls) {
    var d = document.createElement("div");
    if (cls) d.className = cls;
    d.textContent = text;
    screen.appendChild(d);
    screen.scrollTop = screen.scrollHeight;
  }

  function newLine(promptText, secret) {
    var line = document.createElement("div");
    line.className = "line";
    promptEl = document.createElement("span");
    promptEl.id = "prompt";
    promptEl.textContent = promptText;
    cmdEl = document.createElement("input");
    cmdEl.id = "cmd";
    cmdEl.type = secret ? "password" : "text";
    cmdEl.autocomplete = "off";
    cmdEl.spellcheck = false;
    line.appendChild(promptEl);
    line.appendChild(cmdEl);
    screen.appendChild(line);
    cmdEl.focus();
    screen.scrollTop = screen.scrollHeight;
    cmdEl.addEventListener("keydown", onKey);
  }

  function freeze(shownValue) {
    var value = shownValue === undefined ? cmdEl.value : shownValue;
    var d = document.createElement("div");
    d.textContent = promptEl.textContent + value;
    cmdEl.parentNode.replaceWith(d);
  }

  function post(url, data) {
    return fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(data)
    }).then(function (r) { return r.json().then(function (j) { return { status: r.status, body: j }; }); });
  }

  function onKey(e) {
    if (e.key === "ArrowUp" && pw !== null) {
      if (hpos > 0) { hpos--; cmdEl.value = history[hpos]; }
      e.preventDefault();
    } else if (e.key === "ArrowDown" && pw !== null) {
      if (hpos < history.length - 1) { hpos++; cmdEl.value = history[hpos]; }
      else { hpos = history.length; cmdEl.value = ""; }
      e.preventDefault();
    } else if (e.key === "Enter") {
      var value = cmdEl.value;
      if (pw === null) handleLogin(value); else handleCommand(value);
    }
  }

  function handleLogin(value) {
    freeze("");
    post("/login", { password: value }).then(function (r) {
      if (r.status === 200) {
        pw = value;
        print("Inloggad. Skriv help för att se tillgängliga kommandon.");
        print("");
        newLine("C:\\\\web>", false);
      } else {
        print(r.body.error || "Fel lösenord.", "err");
        newLine("Lösenord: ", true);
      }
    }).catch(function () { print("Kunde inte nå servern.", "err"); newLine("Lösenord: ", true); });
  }

  function startPolling(token) {
    var tries = 0;
    var iv = setInterval(function () {
      tries++;
      post("/share-status", { password: pw, token: token }).then(function (r2) {
        var st = r2.body && r2.body.state;
        if (st === "downloaded") {
          print("Länk borttagen (nedladdad): " + token, "err");
          clearInterval(iv);
        } else if (st === "expired" || st === "unknown") {
          print("Länk borttagen (tidsgräns nådd): " + token, "err");
          clearInterval(iv);
        }
      }).catch(function () {});
      if (tries > 40) clearInterval(iv);
    }, 2000);
  }

  function handleCommand(value) {
    var cmd = value.trim();
    freeze();
    if (!cmd) { newLine("C:\\\\web>", false); return; }
    history.push(cmd); hpos = history.length;
    if (cmd === "cls" || cmd === "clear") { screen.innerHTML = ""; newLine("C:\\\\web>", false); return; }
    post("/run", { password: pw, command: cmd }).then(function (r) {
      if (r.status === 200) {
        if (r.body.stdout) print(r.body.stdout.replace(/\\n$/, ""));
        if (r.body.stderr) print(r.body.stderr.replace(/\\n$/, ""), "err");
        if (r.body.share && r.body.share.token) startPolling(r.body.share.token);
      } else {
        print(r.body.error || "Fel.", "err");
      }
      print("");
      newLine("C:\\\\web>", false);
    }).catch(function () { print("Kunde inte nå servern.", "err"); newLine("C:\\\\web>", false); });
  }

  screen.addEventListener("click", function () { if (cmdEl) cmdEl.focus(); });
  print("Webbterminal [Version 1.0]");
  print("Logga in för att fortsätta.");
  print("");
  newLine("Lösenord: ", true);
</script>
</body>
</html>`;

const server = http.createServer((req, res) => {
  const ip = req.headers["x-forwarded-for"] || req.socket.remoteAddress || "okänd";

  if (req.method === "GET" && req.url === "/") {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    return res.end(HTML);
  }

  if (req.method === "GET" && req.url.startsWith("/dl/")) {
    const token = req.url.slice(4).split("?")[0];
    const entry = shares.get(token);
    if (!entry || entry.state !== "active" || Date.now() - entry.createdAt > SHARE_TTL_MS) {
      if (entry && entry.state === "active") { entry.state = "expired"; entry.endedAt = Date.now(); }
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      return res.end("Hittades inte");
    }
    entry.state = "downloaded";
    entry.endedAt = Date.now();

    if (entry.type === "text") {
      res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
      return res.end(entry.content);
    }

    const stream = fs.createReadStream(entry.filePath);
    stream.on("error", () => { res.writeHead(500); res.end("Fel vid läsning av fil"); });
    res.writeHead(200, {
      "Content-Type": "application/octet-stream",
      "Content-Disposition": "attachment; filename=\"" + encodeURIComponent(entry.name) + "\""
    });
    return stream.pipe(res);
  }

  if (req.method === "POST" && req.url === "/share-status") {
    return readJson(req, res, body => {
      if (!passwordOk(body.password)) return send(res, 401, { error: "Ej inloggad." });
      const entry = shares.get(String(body.token || ""));
      if (!entry) return send(res, 200, { state: "unknown" });
      if (entry.state === "active" && Date.now() - entry.createdAt > SHARE_TTL_MS) {
        entry.state = "expired";
        entry.endedAt = Date.now();
      }
      send(res, 200, { state: entry.state });
    });
  }

  if (req.method === "POST" && req.url === "/login") {
    return readJson(req, res, body => {
      if (blocked(ip)) return send(res, 429, { error: "För många försök. Vänta en minut." });
      if (passwordOk(body.password)) return send(res, 200, { ok: true });
      recordFail(ip);
      send(res, 401, { error: "Fel lösenord." });
    });
  }

  if (req.method === "POST" && req.url === "/run") {
    return readJson(req, res, body => {
      if (blocked(ip)) return send(res, 429, { error: "För många försök. Vänta en minut." });
      if (!passwordOk(body.password)) { recordFail(ip); return send(res, 401, { error: "Ej inloggad." }); }

      const command = String(body.command || "").trim();
      if (!command || command.length > 500) return send(res, 400, { error: "Ogiltigt kommando." });

      const done = (err, stdout, stderr) => {
        if (err && err.killed) return send(res, 200, { stdout: stdout || "", stderr: "Kommandot avbröts (timeout 10 s)." });
        send(res, 200, { stdout: stdout || "", stderr: stderr || (err && !stdout ? err.message : "") });
      };
      const opts = { timeout: 10000, maxBuffer: 1024 * 1024 };

      // --- Meta-kommandon för delning, tillgängliga oavsett ALLOW_ANY/ALLOWED ---
      if (command === "shared") {
        let files = [];
        try { files = fs.readdirSync(SHARE_DIR).filter(f => fs.statSync(path.join(SHARE_DIR, f)).isFile()); } catch {}
        return send(res, 200, { stdout: files.length ? files.join("\n") : "(inga filer i shared-mappen)", stderr: "" });
      }
      if (command.startsWith("share ") || command === "share") {
        const name = command.slice(5).trim();
        if (!name) return send(res, 200, { stdout: "", stderr: "Ange ett filnamn: share <fil> (se 'shared' för lista)." });
        const resolved = path.resolve(path.join(SHARE_DIR, name));
        if (!resolved.startsWith(path.resolve(SHARE_DIR) + path.sep)) {
          return send(res, 200, { stdout: "", stderr: "Ogiltigt filnamn." });
        }
        if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
          return send(res, 200, { stdout: "", stderr: "Filen hittades inte i shared-mappen." });
        }
        const token = crypto.randomBytes(16).toString("hex");
        shares.set(token, { type: "file", filePath: resolved, name, createdAt: Date.now(), state: "active" });
        const origin = (req.headers["x-forwarded-proto"] || "http") + "://" + req.headers.host;
        const url = origin + "/dl/" + token;
        return send(res, 200, {
          stdout: "Länk (aktiv i 60 s eller tills den laddas ned en gång):\n" + url,
          stderr: "",
          share: { token }
        });
      }
      if (command.startsWith("note ") || command === "note") {
        const text = command.slice(5);
        if (!text.trim()) return send(res, 200, { stdout: "", stderr: "Ange text: note <text eller kommando>." });
        // Fast token "latest" - samma URL varje gång, skrivs över vid varje note-anrop.
        shares.set("latest", { type: "text", content: text, name: "note.txt", createdAt: Date.now(), state: "active" });
        const origin = (req.headers["x-forwarded-proto"] || "http") + "://" + req.headers.host;
        const url = origin + "/dl/latest";
        return send(res, 200, {
          stdout: "Statisk länk (samma varje gång), aktiv i 60 s eller tills den hämtas en gång:\n" + url + "\nHämta med t.ex.: curl " + url,
          stderr: "",
          share: { token: "latest" }
        });
      }

      if (ALLOW_ANY) return exec(command, opts, done);

      if (command === "help") {
        return send(res, 200, { stdout: "Tillgängliga kommandon:\n  " + ALLOWED.join("\n  ") + "\n  cls / clear\n  shared\n  share <fil>\n  note <text/kommando>", stderr: "" });
      }
      if (/[;&|`$<>\\\n(){}*?"'~]/.test(command)) {
        return send(res, 400, { error: "Specialtecken är inte tillåtna." });
      }
      const parts = command.split(/\s+/);
      if (!ALLOWED.includes(parts[0])) {
        return send(res, 403, { error: "'" + parts[0] + "' är inte tillåtet. Skriv help." });
      }
      execFile(parts[0], parts.slice(1), opts, done);
    });
  }

  res.writeHead(404);
  res.end("Hittades inte");
});

server.listen(PORT, "0.0.0.0", () => {
  console.log("Webbterminal igång på port " + PORT + (ALLOW_ANY ? " (ALLOW_ANY PÅ!)" : ""));
});
