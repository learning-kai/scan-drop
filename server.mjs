import http from "node:http";
import https from "node:https";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { WebSocketServer } from "ws";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PUBLIC_DIR = path.join(__dirname, "public");

const PORT = Number(process.env.PORT || 8899);
const HOST = process.env.HOST || "0.0.0.0";
const TLS_CERT = process.env.TLS_CERT || "";
const TLS_KEY = process.env.TLS_KEY || "";

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

function sanitizeRoomId(raw) {
  if (typeof raw !== "string") return "";
  return raw.trim().replace(/[^a-zA-Z0-9_-]/g, "").toLowerCase().slice(0, 48);
}

function sanitizeLabel(raw, fallback) {
  if (typeof raw !== "string") return fallback;
  const cleaned = raw.trim().slice(0, 40);
  return cleaned || fallback;
}

function handleHttp(req, res) {
  const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);

  if (url.pathname === "/health") {
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ ok: true, runtime: "node" }));
    return;
  }

  let relPath = url.pathname === "/" ? "/index.html" : url.pathname;
  try {
    relPath = decodeURIComponent(relPath);
  } catch {
    res.writeHead(400);
    res.end("Bad Request");
    return;
  }

  const normalized = path.normalize(relPath).replace(/^(\.\.(\/|\\|$))+/, "");
  const filePath = path.join(PUBLIC_DIR, normalized);

  if (!filePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    res.end("Forbidden");
    return;
  }

  fs.stat(filePath, (err, stat) => {
    if (err || !stat.isFile()) {
      // SPA fallback to index.html for clean URLs
      const indexFile = path.join(PUBLIC_DIR, "index.html");
      fs.readFile(indexFile, (indexErr, data) => {
        if (indexErr) {
          res.writeHead(404);
          res.end("Not Found");
          return;
        }
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-cache",
        });
        res.end(data);
      });
      return;
    }

    const ext = path.extname(filePath).toLowerCase();
    const contentType = MIME_TYPES[ext] || "application/octet-stream";
    res.writeHead(200, {
      "Content-Type": contentType,
      "Cache-Control": ext === ".html" ? "no-cache" : "public, max-age=3600",
    });
    fs.createReadStream(filePath).pipe(res);
  });
}

const server =
  TLS_CERT && TLS_KEY
    ? https.createServer(
        {
          cert: fs.readFileSync(TLS_CERT),
          key: fs.readFileSync(TLS_KEY),
        },
        handleHttp
      )
    : http.createServer(handleHttp);

/** @type {Map<string, Set<import('ws').WebSocket>>} */
const rooms = new Map();

function getRoomPeers(roomId) {
  const set = rooms.get(roomId);
  if (!set) return [];
  const peers = [];
  for (const client of set) {
    if (client.readyState === 1 && client._meta) {
      peers.push({
        clientId: client._meta.clientId,
        device: client._meta.device,
        kind: client._meta.kind,
      });
    }
  }
  return peers;
}

function broadcastPeers(roomId, excludeClientId = null) {
  const set = rooms.get(roomId);
  if (!set) return;
  const payload = JSON.stringify({
    type: "peers",
    peers: getRoomPeers(roomId),
  });
  for (const client of set) {
    if (client.readyState !== 1) continue;
    if (excludeClientId && client._meta?.clientId === excludeClientId) continue;
    client.send(payload);
  }
}

const wss = new WebSocketServer({
  noServer: true,
  maxPayload: 2 * 1024 * 1024, // 2 MiB max per frame (chunks are ~256 KiB)
});

server.on("upgrade", (request, socket, head) => {
  const url = new URL(
    request.url || "/",
    `http://${request.headers.host || "localhost"}`
  );
  if (url.pathname !== "/ws") {
    socket.destroy();
    return;
  }

  const roomId = sanitizeRoomId(url.searchParams.get("room"));
  if (!roomId || roomId.length < 4) {
    socket.write("HTTP/1.1 400 Bad Request\r\n\r\n");
    socket.destroy();
    return;
  }

  wss.handleUpgrade(request, socket, head, (ws) => {
    wss.emit("connection", ws, request, url, roomId);
  });
});

wss.on("connection", (ws, _request, url, roomId) => {
  const kind = url.searchParams.get("kind") === "mobile" ? "mobile" : "desktop";
  const device = sanitizeLabel(
    url.searchParams.get("device"),
    kind === "mobile" ? "手机设备" : "电脑设备"
  );
  const clientId = crypto.randomBytes(6).toString("hex");

  ws._meta = { clientId, device, kind, roomId };
  ws._isAlive = true;

  if (!rooms.has(roomId)) {
    rooms.set(roomId, new Set());
  }
  const roomSet = rooms.get(roomId);
  roomSet.add(ws);

  ws.send(
    JSON.stringify({
      type: "welcome",
      clientId,
      peers: getRoomPeers(roomId),
    })
  );
  broadcastPeers(roomId, clientId);

  ws.on("pong", () => {
    ws._isAlive = true;
  });

  ws.on("message", (data, isBinary) => {
    ws._isAlive = true;

    if (!isBinary) {
      const text = data.toString("utf8");
      if (text === "ping") {
        if (ws.readyState === 1) ws.send("pong");
        return;
      }

      let outbound = text;
      let targetClientId = null;
      try {
        const parsed = JSON.parse(text);
        if (parsed && typeof parsed === "object") {
          if (parsed.type === "ping") {
            if (ws.readyState === 1) ws.send(JSON.stringify({ type: "pong" }));
            return;
          }
          parsed.from = clientId;
          parsed.fromDevice = device;
          parsed.fromKind = kind;
          targetClientId = parsed.to || null;
          outbound = JSON.stringify(parsed);
        }
      } catch {
        // Relay raw string
      }

      for (const peer of roomSet) {
        if (peer === ws || peer.readyState !== 1) continue;
        if (targetClientId && peer._meta?.clientId !== targetClientId) continue;
        peer.send(outbound);
      }
      return;
    }

    // Binary chunk relay (zero disk storage)
    for (const peer of roomSet) {
      if (peer !== ws && peer.readyState === 1) {
        peer.send(data, { binary: true });
      }
    }
  });

  const cleanup = () => {
    roomSet.delete(ws);
    if (roomSet.size === 0) {
      rooms.delete(roomId);
    } else {
      broadcastPeers(roomId);
    }
  };

  ws.on("close", cleanup);
  ws.on("error", cleanup);
});

// Keepalive sweep to clean zombie sockets
const heartbeatTimer = setInterval(() => {
  for (const roomSet of rooms.values()) {
    for (const ws of roomSet) {
      if (ws._isAlive === false) {
        ws.terminate();
        continue;
      }
      ws._isAlive = false;
      try {
        ws.ping();
      } catch {
        ws.terminate();
      }
    }
  }
}, 30000);

server.on("close", () => clearInterval(heartbeatTimer));

server.listen(PORT, HOST, () => {
  const proto = TLS_CERT && TLS_KEY ? "https" : "http";
  console.log(`ScanDrop server listening on ${proto}://${HOST}:${PORT}`);
});
