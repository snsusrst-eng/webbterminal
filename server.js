// Webbterminal – kör INGA kommandon på servern. Allt du skriver sparas bara
// som text på en fast, statisk länk som du kan curla från en annan dator.
// Du kör själv kommandot där manuellt efter att du hämtat texten.
//
// Sätt hemligheten APP_PASSWORD på hosten (Render: Environment, Replit: Secrets).

const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const PORT = process.env.PORT || 3000;
const PASSWORD = process.env.APP_PASSWORD;

if (!PASSWORD) {
  console.error("FEL: Sätt miljövariabeln APP_PASSWORD och starta om.");
  process.exit(1);
}

// --- Delning: en fil eller ett sparat kommando, nåbart en gång eller i max 60 s ---
const SHARE_DIR = path.join(__dirname, "shared");
fs.mkdirSync(SHARE_DIR, { recursive: true });
const SHARE_TTL_MS = 60 * 1000;      // hur länge en länk är aktiv
const SHARE_KEEP_MS = 5 * 60 * 1000; // hur länge statusen (borttagen) går att fråga om

const shares = new Map(); // token -> { type: "file"|"text", filePath/content, name, createdAt, state, endedAt }

// Den fasta platsen för "senast skrivna kommando". Alltid samma URL: /dl/latest
const LATEST_TOKEN = "latest";

// Tidsstämpel när SERVERN startade - visas i gränssnittet så du kan se
// om en ny deploy faktiskt är live (jämför med tiden du committade).
const BUILD_TIME = new Date().toISOString();

function setLatest(text) {
  shares.set(LATEST_TOKEN, {
    type: "text",
    content: text,
    name: "command.txt",
    createdAt: Date.now(),
    state: "active"
  });
}

function sweepShares() {
  const now = Date.now();
  for (const [token, entry] of shares) {
    if (entry.state === "active" && now - entry.createdAt > SHARE_TTL_MS) {
      entry.state = "expired";
      entry.endedAt = now;
    }
    if (entry.state !== "active" && now - entry.endedAt > SHARE_KEEP_MS && token !== LATEST_TOKEN) {
      shares.delete(token);
    }
  }
}
setInterval(sweepShares, 5000);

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
  .ok { color: #3dd68c; }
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
  var pollIv = null;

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

  // Pollar status på den fasta kommando-länken och skriver i rött när den försvinner.
  function startLatestPolling() {
    if (pollIv) clearInterval(pollIv);
    var sawActive = false;
    pollIv = setInterval(function () {
      post("/share-status", { password: pw, token: "latest" }).then(function (r2) {
        var st = r2.body && r2.body.state;
        if (st === "active") { sawActive = true; return; }
        if (sawActive && (st === "downloaded" || st === "expired")) {
          print("Kommandolänken borttagen (" + (st === "downloaded" ? "hämtad" : "tidsgräns nådd") + ").", "err");
          sawActive = false;
        }
      }).catch(function () {});
    }, 2000);
  }

  function handleCommand(value) {
    var cmd = value.trim();
    freeze();
    if (!cmd) { newLine("C:\\\\web>", false); return; }
    history.push(cmd); hpos = history.length;
    if (cmd === "cls" || cmd === "clear") { screen.innerHTML = ""; newLine("C:\\\\web>", false); return; }
    print("(väntar på svar från servern – kan ta upp till en minut om den legat inaktiv...)");
    post("/run", { password: pw, command: cmd }).then(function (r) {
      if (r.status === 200) {
        if (r.body.stdout) print(r.body.stdout.replace(/\\n$/, ""), r.body.ok ? "ok" : "");
        if (r.body.stderr) print(r.body.stderr.replace(/\\n$/, ""), "err");
      } else {
        print(r.body.error || "Fel.", "err");
      }
      print("");
      newLine("C:\\\\web>", false);
    }).catch(function () { print("Kunde inte nå servern.", "err"); newLine("C:\\\\web>", false); });
  }

  screen.addEventListener("click", function () { if (cmdEl) cmdEl.focus(); });
  print("Webbterminal [Version 2.1, server startad ${BUILD_TIME}]");
  print("Logga in för att fortsätta.");
  print("");
  newLine("Lösenord: ", true);
  startLatestPolling();
</script>
</body>
</html>`;

const server = http.createServer((req, res) => {
  const ip = req.headers["x-forwarded-for"] || req.socket.remoteAddress || "okänd";

  if (req.method === "GET" && req.url === "/") {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store, no-cache, must-revalidate" });
    return res.end(HTML);
  }

  // Publik nedladdning/hämtning - ingen inloggning krävs här, annars kan du inte curla den.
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
      if (!command || command.length > 2000) return send(res, 400, { error: "Ogiltig text." });

      if (command === "help") {
        return send(res, 200, {
          stdout:
            "Skriv vilken text/vilket kommando som helst och tryck Enter:\n" +
            "  Det sparas på en fast länk: /dl/latest (skrivs över varje gång du skriver nåt nytt).\n" +
            "  Hämta det på en annan dator med: curl " +
            "<din-url>" + "/dl/latest\n" +
            "  Länken försvinner av sig själv efter första hämtningen eller efter 60 s.\n\n" +
            "Övriga kommandon:\n" +
            "  cls / clear        - rensa skärmen\n" +
            "  shared             - lista filer i shared-mappen\n" +
            "  share <fil>        - dela en fil från shared-mappen (egen slumpad länk)",
          stderr: ""
        });
      }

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
          stderr: ""
        });
      }

      // --- Allt annat: spara texten på den fasta länken /dl/latest, skriv över ev. tidigare. ---
      setLatest(command);
      const origin = (req.headers["x-forwarded-proto"] || "http") + "://" + req.headers.host;
      const url = origin + "/dl/latest";
      return send(res, 200, {
        ok: true,
        stdout: "Sparat. Hämta med: curl " + url,
        stderr: ""
      });
    });
  }

  res.writeHead(404);
  res.end("Hittades inte");
});

server.listen(PORT, "0.0.0.0", () => {
  console.log("Webbterminal igång på port " + PORT);
});
