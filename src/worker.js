import { DurableObject } from "cloudflare:workers";

function sanitizeRoomId(raw) {
  if (typeof raw !== "string") return "";
  return raw.trim().replace(/[^a-zA-Z0-9_-]/g, "").toLowerCase().slice(0, 48);
}

function sanitizeLabel(raw, fallback) {
  if (typeof raw !== "string") return fallback;
  const cleaned = raw.trim().slice(0, 40);
  return cleaned || fallback;
}

export class TransferRoom extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.ctx.setWebSocketAutoResponse(
      new WebSocketRequestResponsePair("ping", "pong")
    );
  }

  async fetch(request) {
    if (request.headers.get("Upgrade") !== "websocket") {
      return new Response("Expected WebSocket upgrade", { status: 426 });
    }

    const url = new URL(request.url);
    const kind = url.searchParams.get("kind") === "mobile" ? "mobile" : "desktop";
    const device = sanitizeLabel(
      url.searchParams.get("device"),
      kind === "mobile" ? "手机设备" : "电脑设备"
    );
    const clientId = crypto.randomUUID().slice(0, 12);

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);

    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({
      clientId,
      device,
      kind,
      joinedAt: Date.now(),
    });

    this.safeSend(
      server,
      JSON.stringify({
        type: "welcome",
        clientId,
        peers: this.collectPeers(),
      })
    );
    this.broadcastPeers(clientId);

    return new Response(null, { status: 101, webSocket: client });
  }

  collectPeers() {
    const sockets = this.ctx.getWebSockets();
    const peers = [];
    for (const ws of sockets) {
      try {
        const meta = ws.deserializeAttachment();
        if (meta && meta.clientId) {
          peers.push({
            clientId: meta.clientId,
            device: meta.device,
            kind: meta.kind,
          });
        }
      } catch {
        // Ignore stale sockets
      }
    }
    return peers;
  }

  broadcastPeers(excludeClientId = null) {
    const payload = JSON.stringify({
      type: "peers",
      peers: this.collectPeers(),
    });
    for (const ws of this.ctx.getWebSockets()) {
      const meta = ws.deserializeAttachment();
      if (excludeClientId && meta?.clientId === excludeClientId) continue;
      this.safeSend(ws, payload);
    }
  }

  safeSend(ws, data) {
    try {
      ws.send(data);
    } catch {
      try {
        ws.close(1011, "Send failed");
      } catch {
        // Already closed
      }
    }
  }

  async webSocketMessage(ws, message) {
    if (message === "ping") {
      this.safeSend(ws, "pong");
      return;
    }

    const senderMeta = ws.deserializeAttachment() || {};

    // Text control frame: attach sender info if JSON and relay to room peers
    if (typeof message === "string") {
      let outbound = message;
      try {
        const parsed = JSON.parse(message);
        if (parsed && typeof parsed === "object") {
          if (parsed.type === "ping") {
            this.safeSend(ws, JSON.stringify({ type: "pong" }));
            return;
          }
          parsed.from = senderMeta.clientId || "";
          parsed.fromDevice = senderMeta.device || "";
          parsed.fromKind = senderMeta.kind || "desktop";
          outbound = JSON.stringify(parsed);

          if (parsed.to) {
            for (const peer of this.ctx.getWebSockets()) {
              if (peer === ws) continue;
              const pMeta = peer.deserializeAttachment();
              if (pMeta?.clientId === parsed.to) {
                this.safeSend(peer, outbound);
                break;
              }
            }
            return;
          }
        }
      } catch {
        // Relay raw text if non-JSON
      }

      for (const peer of this.ctx.getWebSockets()) {
        if (peer !== ws) {
          this.safeSend(peer, outbound);
        }
      }
      return;
    }

    // Binary frame (encrypted/raw file chunk): zero-storage relay to other room peers
    for (const peer of this.ctx.getWebSockets()) {
      if (peer !== ws) {
        this.safeSend(peer, message);
      }
    }
  }

  async webSocketClose(ws) {
    try {
      ws.close();
    } catch {
      // Ignore
    }
    this.broadcastPeers();
  }

  async webSocketError(ws) {
    try {
      ws.close(1011, "WebSocket error");
    } catch {
      // Ignore
    }
    this.broadcastPeers();
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/ws") {
      const roomId = sanitizeRoomId(url.searchParams.get("room"));
      if (!roomId || roomId.length < 4) {
        return new Response("Invalid room id", { status: 400 });
      }
      const id = env.TRANSFER_ROOM.idFromName(roomId);
      const stub = env.TRANSFER_ROOM.get(id);
      return stub.fetch(request);
    }

    if (url.pathname === "/health") {
      return Response.json({ ok: true, runtime: "cloudflare-workers" });
    }

    return env.ASSETS.fetch(request);
  },
};
