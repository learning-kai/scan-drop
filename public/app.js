(function () {
  "use strict";

  const WS_CHUNK_SIZE = 128 * 1024; // 128 KiB per WebSocket binary frame
  const P2P_CHUNK_SIZE = 32 * 1024; // 32 KiB per WebRTC DataChannel frame (safe across all browsers)
  const P2P_SMALL_CHUNK_SIZE = 16 * 1024; // Fallback if SCTP maxMessageSize < 40 KiB
  const WS_ACK_WINDOW = 10; // Max chunks in-flight over WS relay
  const P2P_ACK_WINDOW = 32; // Max chunks in-flight over P2P (32 * 32 KiB = 1 MiB)
  const P2P_MAX_BUFFERED = 1024 * 1024; // 1 MiB DataChannel buffer watermark
  const P2P_CONNECT_TIMEOUT_MS = 15000; // Generous 15s window for multi-NIC/IPv6/ICE-TCP (WS is usable at 0ms)
  const P2P_BG_PROBE_TIMEOUT_MS = 10000; // Silent background probe timeout
  const P2P_DISCONNECTED_GRACE_MS = 3500; // Wait briefly before failing on transient Wi-Fi/mobile roam
  const P2P_MAX_AUTO_RETRIES = 1; // One automatic fresh-ICE retry on initial probe failure
  const P2P_BG_BACKOFF_MS = [25000, 45000, 90000, 180000, 300000]; // 25s -> 45s -> 1.5m -> 3m -> 5m cap
  const P2P_EVENT_REPROBE_COOLDOWN_MS = 12000;
  // Dual-stack IPv4 + IPv6 STUN servers (reveals global IPv6 srflx even when browser mDNS hides host IPv6!)
  const RTC_ICE_SERVERS = [
    { urls: "stun:stun.hitv.com:3478" },
    { urls: "stun:stun.miwifi.com:3478" },
    { urls: "stun:stun.douyucdn.cn:18000" },
    { urls: "stun:stun.cloudflare.com:3478" },
  ];
  const HEARTBEAT_MS = 20000;
  const STORAGE_AUTO_DL = "scandrop_auto_download";
  const STORAGE_AUTO_COPY = "scandrop_auto_copy";
  const MAX_TEXT_FILE_COPY_BYTES = 2 * 1024 * 1024;
  const LOCAL_BRIDGE_BASE = "http://127.0.0.1:18899";
  const LOCAL_BRIDGE_HEADERS = { "X-ScanDrop-Bridge": "1" };

  const encoder = new TextEncoder();
  const decoder = new TextDecoder();

  const dom = {
    connPill: document.getElementById("conn-pill"),
    connText: document.getElementById("conn-text"),
    qrStage: document.getElementById("qr-stage"),
    roomCodeText: document.getElementById("room-code-text"),
    btnCopyCode: document.getElementById("btn-copy-code"),
    routeNote: document.getElementById("route-note"),
    routeText: document.getElementById("route-text"),
    securityNote: document.getElementById("security-note"),
    securityIcon: document.getElementById("security-icon"),
    securityText: document.getElementById("security-text"),
    peerList: document.getElementById("peer-list"),
    btnCopyLink: document.getElementById("btn-copy-link"),
    btnNewRoom: document.getElementById("btn-new-room"),
    joinRoomForm: document.getElementById("join-room-form"),
    joinRoomInput: document.getElementById("join-room-input"),
    btnJoinRoom: document.getElementById("btn-join-room"),
    btnToggleQr: document.getElementById("btn-toggle-qr"),
    btnCamera: document.getElementById("btn-camera"),
    btnPickFiles: document.getElementById("btn-pick-files"),
    inputCamera: document.getElementById("input-camera"),
    inputFiles: document.getElementById("input-files"),
    dropzone: document.getElementById("dropzone"),
    dropOverlay: document.getElementById("drop-overlay"),
    textInput: document.getElementById("text-input"),
    btnSendText: document.getElementById("btn-send-text"),
    chkAutoCopy: document.getElementById("chk-auto-copy"),
    chkAutoDownload: document.getElementById("chk-auto-download"),
    bridgeBar: document.getElementById("bridge-bar"),
    bridgeText: document.getElementById("bridge-text"),
    bridgeActions: document.getElementById("bridge-actions"),
    btnCheckBridge: document.getElementById("btn-check-bridge"),
    pendingCopyBanner: document.getElementById("pending-copy-banner"),
    pendingCopyText: document.getElementById("pending-copy-text"),
    btnClearFeed: document.getElementById("btn-clear-feed"),
    feedList: document.getElementById("feed-list"),
    emptyState: document.getElementById("empty-state"),
    lightbox: document.getElementById("lightbox"),
    lightboxImg: document.getElementById("lightbox-img"),
    toast: document.getElementById("toast"),
  };

  const state = {
    roomId: "",
    shareUrl: "",
    cryptoKey: null,
    keyBase64: "",
    e2eeEnabled: false,
    e2eeCompatMode: false,
    clientId: "",
    deviceName: detectDeviceName(),
    deviceKind: isMobileDevice() ? "mobile" : "desktop",
    peers: [],
    ws: null,
    wsConnected: false,
    reconnectAttempts: 0,
    reconnectTimer: null,
    heartbeatTimer: null,
    autoCopy: localStorage.getItem(STORAGE_AUTO_COPY) === "true",
    autoDownload: localStorage.getItem(STORAGE_AUTO_DL) === "true",
    localBridgeReady: false,
    pendingAutoCopy: null,
    flushingAutoCopy: false,
    sendQueue: [],
    sending: false,
    incomingTransfers: new Map(), // transferId -> transfer state
    outgoingAckWaiters: new Map(), // transferId -> { startAcked, lastAck, lastContiguousAck, waiters: [] }
    objectUrls: [],
    p2p: {
      supported: typeof window.RTCPeerConnection === "function",
      status: "idle", // idle | probing | p2p-lan | p2p-ts | p2p-ipv6 | p2p-wan | relay | multi | unsupported
      peerId: "",
      sid: "",
      pc: null,
      dc: null,
      pendingRemoteIce: [],
      remoteDescSet: false,
      connectTimer: null,
      disconnectTimer: null,
      retryTimer: null,
      bgTimer: null,
      statsTimer: null,
      silentBg: false,
      bgStep: 0,
      autoRetryCount: 0,
      lastReprobeAt: 0,
      fallbackReason: "",
      diag: null,
    },
  };

  // -------------------------
  // Environment & Helpers
  // -------------------------

  function isMobileDevice() {
    return /Android|iPhone|iPad|iPod|HarmonyOS|Mobile/i.test(navigator.userAgent);
  }

  function detectDeviceName() {
    const ua = navigator.userAgent;
    if (/iPhone/i.test(ua)) return "iPhone";
    if (/iPad/i.test(ua)) return "iPad";
    if (/HarmonyOS/i.test(ua)) return "华为手机";
    if (/Android/i.test(ua)) return "Android 手机";
    if (/Macintosh|Mac OS X/i.test(ua)) return "Mac 电脑";
    if (/Windows/i.test(ua)) return "Windows 电脑";
    if (/Linux/i.test(ua)) return "Linux 电脑";
    return isMobileDevice() ? "手机设备" : "电脑设备";
  }

  function randomId(len = 8) {
    const chars = "abcdefghjkmnpqrstuvwxyz23456789";
    const bytes = new Uint8Array(len);
    if (window.crypto && window.crypto.getRandomValues) {
      window.crypto.getRandomValues(bytes);
    } else {
      for (let i = 0; i < len; i++) bytes[i] = Math.floor(Math.random() * 256);
    }
    let out = "";
    for (let i = 0; i < len; i++) out += chars[bytes[i] % chars.length];
    return out;
  }

  function formatBytes(bytes) {
    if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
    return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  }

  function bytesToBase64Url(bytes) {
    let binary = "";
    for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
    return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  }

  function base64UrlToBytes(str) {
    const padded = str.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((str.length + 3) % 4);
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  }

  function escapeHtml(text) {
    return String(text || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  let toastTimer = null;
  function showToast(msg) {
    dom.toast.textContent = msg;
    dom.toast.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      dom.toast.classList.remove("show");
    }, 2400);
  }

  function canCopyImageToClipboard() {
    return Boolean(
      window.isSecureContext &&
        navigator.clipboard &&
        navigator.clipboard.write &&
        typeof ClipboardItem !== "undefined"
    );
  }

  async function copyToClipboard(text, options = {}) {
    const { requireUserGesture = false } = options;
    if (navigator.clipboard && navigator.clipboard.writeText && window.isSecureContext) {
      if (!document.hasFocus()) {
        throw new Error("DOCUMENT_UNFOCUSED");
      }
      await navigator.clipboard.writeText(text);
      return;
    }

    // Plain HTTP fallback: never falsely report success when unfocused or lacking gesture
    if (!document.hasFocus()) {
      throw new Error("DOCUMENT_UNFOCUSED");
    }
    if (requireUserGesture && navigator.userActivation && !navigator.userActivation.isActive) {
      throw new Error("USER_GESTURE_REQUIRED");
    }

    let eventHandled = false;
    const onCopy = (e) => {
      if (e.clipboardData) {
        e.clipboardData.setData("text/plain", text);
        e.preventDefault();
        eventHandled = true;
      }
    };

    const prevActive = document.activeElement;
    const scrollX = window.scrollX;
    const scrollY = window.scrollY;
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("aria-hidden", "true");
    ta.style.position = "fixed";
    ta.style.top = "0";
    ta.style.left = "0";
    ta.style.width = "2px";
    ta.style.height = "2px";
    ta.style.padding = "0";
    ta.style.border = "0";
    ta.style.opacity = "0.01";
    ta.style.fontSize = "16px";
    document.body.appendChild(ta);

    let ok = false;
    document.addEventListener("copy", onCopy, true);
    try {
      ta.focus({ preventScroll: true });
      ta.select();
      const range = document.createRange();
      range.selectNodeContents(ta);
      const sel = window.getSelection();
      if (sel) {
        sel.removeAllRanges();
        sel.addRange(range);
      }
      ta.setSelectionRange(0, text.length);
      ok = document.execCommand("copy");
    } finally {
      document.removeEventListener("copy", onCopy, true);
      ta.remove();
      if (prevActive && typeof prevActive.focus === "function") {
        try {
          prevActive.focus({ preventScroll: true });
        } catch {
          // ignore
        }
      }
      window.scrollTo(scrollX, scrollY);
    }

    if (!ok || !eventHandled) {
      throw new Error("EXEC_COPY_FAILED");
    }
  }

  function isTextCopyableFile(name, mime, size) {
    if (!Number.isFinite(size) || size <= 0 || size > MAX_TEXT_FILE_COPY_BYTES) {
      return false;
    }
    const lowerMime = String(mime || "").toLowerCase();
    if (
      lowerMime.startsWith("text/") ||
      lowerMime === "application/json" ||
      lowerMime === "application/xml" ||
      lowerMime === "application/javascript" ||
      lowerMime === "application/x-javascript"
    ) {
      return true;
    }
    return /\.(txt|md|markdown|json|csv|log|js|mjs|cjs|ts|tsx|jsx|py|html|htm|css|yml|yaml|xml|sh|bash|zsh|ini|conf|cfg|toml|sql|go|rs|java|c|cpp|h|hpp)$/i.test(
      String(name || "")
    );
  }

  function isImageFile(name, mime) {
    return (
      String(mime || "").toLowerCase().startsWith("image/") ||
      /\.(png|jpe?g|webp|gif|bmp)$/i.test(String(name || ""))
    );
  }

  async function prepareImagePngBlob(blob) {
    if (blob.type === "image/png") {
      return blob;
    }
    const tmpUrl = URL.createObjectURL(blob);
    try {
      const img = await new Promise((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = () => reject(new Error("图片解码失败"));
        el.src = tmpUrl;
      });
      const canvas = document.createElement("canvas");
      canvas.width = img.naturalWidth || img.width;
      canvas.height = img.naturalHeight || img.height;
      const ctx = canvas.getContext("2d");
      if (!ctx) throw new Error("Canvas unavailable");
      ctx.drawImage(img, 0, 0);
      const pngBlob = await new Promise((resolve, reject) => {
        canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("PNG encode failed"))), "image/png");
      });
      return pngBlob;
    } finally {
      URL.revokeObjectURL(tmpUrl);
    }
  }

  async function copyImageToClipboard(pngBlobOrPromise) {
    if (!canCopyImageToClipboard()) {
      throw new Error("HTTP_IMAGE_NEEDS_HTTPS");
    }
    if (!document.hasFocus()) {
      throw new Error("DOCUMENT_UNFOCUSED");
    }
    await navigator.clipboard.write([
      new ClipboardItem({ "image/png": pngBlobOrPromise }),
    ]);
  }

  function flashCopied(btn, originalLabel) {
    if (!btn) return;
    const base = originalLabel || btn.dataset.origLabel || btn.textContent;
    btn.dataset.origLabel = base;
    btn.classList.add("copied");
    btn.textContent = "✓ 已复制";
    clearTimeout(btn._copyResetTimer);
    btn._copyResetTimer = setTimeout(() => {
      btn.classList.remove("copied");
      btn.textContent = base;
    }, 1800);
  }

  function clearPendingAutoCopy() {
    state.pendingAutoCopy = null;
    if (dom.pendingCopyBanner) {
      dom.pendingCopyBanner.hidden = true;
    }
  }

  function setPendingAutoCopy(job) {
    state.pendingAutoCopy = job;
    if (dom.pendingCopyBanner && dom.pendingCopyText) {
      const hint = window.isSecureContext
        ? "页面未聚焦，切换回此窗口或点此立即复制"
        : "浏览器限制了自动复制，点此或点击页面空白处立即复制";
      dom.pendingCopyText.textContent = `${hint}：${job.label}`;
      dom.pendingCopyBanner.hidden = false;
    }
  }

  async function flushPendingAutoCopy(options = {}) {
    const { silentFail = false, fromGesture = false } = options;
    const job = state.pendingAutoCopy;
    if (!job || state.flushingAutoCopy) return;
    state.flushingAutoCopy = true;
    try {
      await job.run(fromGesture);
      if (state.pendingAutoCopy === job) {
        clearPendingAutoCopy();
      }
      flashCopied(job.btn, job.originalLabel);
      showToast(`已复制到剪贴板：${job.label}`);
    } catch (err) {
      if (silentFail) {
        return;
      }
      if (err && err.message === "HTTP_IMAGE_NEEDS_HTTPS") {
        if (state.pendingAutoCopy === job) clearPendingAutoCopy();
        showToast("当前为 HTTP 网页，浏览器禁止写入图片剪贴板，请改用 HTTPS 地址或右键图片复制");
      } else {
        showToast("复制失败，请点击卡片上的复制按钮重试");
      }
    } finally {
      state.flushingAutoCopy = false;
    }
  }

  function updateBridgeUi() {
    if (!dom.bridgeBar || !dom.bridgeText || !dom.bridgeActions) return;
    if (state.deviceKind !== "desktop" || !state.autoCopy) {
      dom.bridgeBar.hidden = true;
      return;
    }
    dom.bridgeBar.hidden = false;
    if (state.localBridgeReady) {
      dom.bridgeBar.classList.add("connected");
      dom.bridgeText.textContent = "Windows 后台剪贴板助手已连接（最小化/挂后台也能自动复制文字和图片）";
      dom.bridgeActions.style.display = "none";
    } else {
      dom.bridgeBar.classList.remove("connected");
      dom.bridgeText.textContent = "挂后台/最小化自动复制需要运行本地小助手（支持文字+图片）";
      dom.bridgeActions.style.display = "inline-flex";
    }
  }

  async function fetchLocalBridge(path, init = {}, timeoutMs = 2000) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(`${LOCAL_BRIDGE_BASE}${path}`, {
        ...init,
        headers: {
          ...LOCAL_BRIDGE_HEADERS,
          ...(init.headers || {}),
        },
        signal: ctrl.signal,
      });
      if (!res.ok) throw new Error(`BRIDGE_HTTP_${res.status}`);
      return res;
    } finally {
      clearTimeout(timer);
    }
  }

  async function probeLocalBridge(showFeedback = false) {
    if (state.deviceKind !== "desktop") return false;
    try {
      await fetchLocalBridge("/health", { method: "GET" }, 1400);
      state.localBridgeReady = true;
      updateBridgeUi();
      if (showFeedback) {
        showToast("已连接 Windows 后台剪贴板助手");
      }
      return true;
    } catch {
      state.localBridgeReady = false;
      updateBridgeUi();
      if (showFeedback) {
        showToast("未检测到本地助手，请先下载解压并运行脚本");
      }
      return false;
    }
  }

  async function copyTextViaLocalBridge(text) {
    if (state.deviceKind !== "desktop") throw new Error("BRIDGE_DESKTOP_ONLY");
    await fetchLocalBridge(
      "/copy/text",
      {
        method: "POST",
        headers: { "Content-Type": "text/plain; charset=utf-8" },
        body: String(text || ""),
      },
      3000
    );
    if (!state.localBridgeReady) {
      state.localBridgeReady = true;
      updateBridgeUi();
    }
  }

  async function copyImageViaLocalBridge(pngBlob) {
    if (state.deviceKind !== "desktop") throw new Error("BRIDGE_DESKTOP_ONLY");
    if (!pngBlob) throw new Error("NO_PNG_BLOB");
    await fetchLocalBridge(
      "/copy/image",
      {
        method: "POST",
        headers: { "Content-Type": "image/png" },
        body: pngBlob,
      },
      5000
    );
    if (!state.localBridgeReady) {
      state.localBridgeReady = true;
      updateBridgeUi();
    }
  }

  async function tryAutoCopy(job) {
    try {
      await job.run(false);
      clearPendingAutoCopy();
      flashCopied(job.btn, job.originalLabel);
      showToast(`已收到并自动复制：${job.label}`);
      return true;
    } catch (err) {
      // Background / unfocused or HTTP fallback: try Windows local clipboard bridge if available
      if (state.deviceKind === "desktop" && typeof job.runBridge === "function") {
        try {
          await job.runBridge();
          clearPendingAutoCopy();
          flashCopied(job.btn, job.originalLabel);
          showToast(`已后台自动复制：${job.label}`);
          return true;
        } catch {
          if (state.localBridgeReady) {
            state.localBridgeReady = false;
            updateBridgeUi();
          }
        }
      }
      if (err && err.message === "HTTP_IMAGE_NEEDS_HTTPS") {
        showToast(`已收到图片 ${job.label}（HTTP 网页无法自动复制图片，请用 HTTPS 或运行后台助手）`);
        return false;
      }
      setPendingAutoCopy(job);
      showToast(`已收到 ${job.label}，切回窗口或点顶部横幅即可复制`);
      return false;
    }
  }

  function getRemotePeers() {
    return state.peers.filter((p) => p.clientId !== state.clientId);
  }

  // -------------------------
  // E2EE (AES-256-GCM: native WebCrypto on HTTPS/localhost, pure-JS fallback on plain HTTP)
  // -------------------------

  function hasSubtleCrypto() {
    return Boolean(window.crypto && window.crypto.subtle && window.isSecureContext);
  }

  function hasRandomValues() {
    return Boolean(window.crypto && typeof window.crypto.getRandomValues === "function");
  }

  // Zero-dependency NIST SP 800-38D AES-256-GCM for plain HTTP contexts where crypto.subtle is unavailable.
  const AES_SBOX = new Uint8Array([
    0x63,0x7c,0x77,0x7b,0xf2,0x6b,0x6f,0xc5,0x30,0x01,0x67,0x2b,0xfe,0xd7,0xab,0x76,
    0xca,0x82,0xc9,0x7d,0xfa,0x59,0x47,0xf0,0xad,0xd4,0xa2,0xaf,0x9c,0xa4,0x72,0xc0,
    0xb7,0xfd,0x93,0x26,0x36,0x3f,0xf7,0xcc,0x34,0xa5,0xe5,0xf1,0x71,0xd8,0x31,0x15,
    0x04,0xc7,0x23,0xc3,0x18,0x96,0x05,0x9a,0x07,0x12,0x80,0xe2,0xeb,0x27,0xb2,0x75,
    0x09,0x83,0x2c,0x1a,0x1b,0x6e,0x5a,0xa0,0x52,0x3b,0xd6,0xb3,0x29,0xe3,0x2f,0x84,
    0x53,0xd1,0x00,0xed,0x20,0xfc,0xb1,0x5b,0x6a,0xcb,0xbe,0x39,0x4a,0x4c,0x58,0xcf,
    0xd0,0xef,0xaa,0xfb,0x43,0x4d,0x33,0x85,0x45,0xf9,0x02,0x7f,0x50,0x3c,0x9f,0xa8,
    0x51,0xa3,0x40,0x8f,0x92,0x9d,0x38,0xf5,0xbc,0xb6,0xda,0x21,0x10,0xff,0xf3,0xd2,
    0xcd,0x0c,0x13,0xec,0x5f,0x97,0x44,0x17,0xc4,0xa7,0x7e,0x3d,0x64,0x5d,0x19,0x73,
    0x60,0x81,0x4f,0xdc,0x22,0x2a,0x90,0x88,0x46,0xee,0xb8,0x14,0xde,0x5e,0x0b,0xdb,
    0xe0,0x32,0x3a,0x0a,0x49,0x06,0x24,0x5c,0xc2,0xd3,0xac,0x62,0x91,0x95,0xe4,0x79,
    0xe7,0xc8,0x37,0x6d,0x8d,0xd5,0x4e,0xa9,0x6c,0x56,0xf4,0xea,0x65,0x7a,0xae,0x08,
    0xba,0x78,0x25,0x2e,0x1c,0xa6,0xb4,0xc6,0xe8,0xdd,0x74,0x1f,0x4b,0xbd,0x8b,0x8a,
    0x70,0x3e,0xb5,0x66,0x48,0x03,0xf6,0x0e,0x61,0x35,0x57,0xb9,0x86,0xc1,0x1d,0x9e,
    0xe1,0xf8,0x98,0x11,0x69,0xd9,0x8e,0x94,0x9b,0x1e,0x87,0xe9,0xce,0x55,0x28,0xdf,
    0x8c,0xa1,0x89,0x0d,0xbf,0xe6,0x42,0x68,0x41,0x99,0x2d,0x0f,0xb0,0x54,0xbb,0x16,
  ]);
  const AES_RCON = [0x01, 0x02, 0x04, 0x08, 0x10, 0x20, 0x40, 0x80];

  // Lazy 32-bit AES T-tables (TE0..TE3) & 4-bit GHASH reduction table
  let AES_TE0 = null;
  let AES_TE1 = null;
  let AES_TE2 = null;
  let AES_TE3 = null;
  const GHASH_R = new Uint32Array([
    0x00000000, 0x1c200000, 0x38400000, 0x24600000,
    0x70800000, 0x6ca00000, 0x48c00000, 0x54e00000,
    0xe1000000, 0xfd200000, 0xd9400000, 0xc5600000,
    0x91800000, 0x8da00000, 0xa9c00000, 0xb5e00000,
  ]);

  function ensureAesTables() {
    if (AES_TE0) return;
    AES_TE0 = new Uint32Array(256);
    AES_TE1 = new Uint32Array(256);
    AES_TE2 = new Uint32Array(256);
    AES_TE3 = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      const s = AES_SBOX[i];
      const s2 = ((s << 1) ^ ((s & 0x80) ? 0x1b : 0)) & 0xff;
      const s3 = s2 ^ s;
      const t0 = ((s2 << 24) | (s << 16) | (s << 8) | s3) >>> 0;
      AES_TE0[i] = t0;
      AES_TE1[i] = ((t0 >>> 8) | (t0 << 24)) >>> 0;
      AES_TE2[i] = ((t0 >>> 16) | (t0 << 16)) >>> 0;
      AES_TE3[i] = ((t0 >>> 24) | (t0 << 8)) >>> 0;
    }
  }

  function createJsAes256Gcm(keyBytes) {
    if (!(keyBytes instanceof Uint8Array) || keyBytes.length !== 32) {
      throw new Error("AES-256 key must be 32 bytes");
    }
    ensureAesTables();

    // Expand 32-byte key into 60 big-endian 32-bit round key words (14 rounds)
    const rk = new Uint32Array(60);
    for (let i = 0; i < 8; i++) {
      const o = i * 4;
      rk[i] = ((keyBytes[o] << 24) | (keyBytes[o + 1] << 16) | (keyBytes[o + 2] << 8) | keyBytes[o + 3]) >>> 0;
    }
    let rconIdx = 0;
    for (let i = 8; i < 60; i++) {
      let t = rk[i - 1];
      if ((i & 7) === 0) {
        t = (
          ((AES_SBOX[(t >>> 16) & 0xff] ^ AES_RCON[rconIdx++]) << 24) |
          (AES_SBOX[(t >>> 8) & 0xff] << 16) |
          (AES_SBOX[t & 0xff] << 8) |
          AES_SBOX[(t >>> 24) & 0xff]
        ) >>> 0;
      } else if ((i & 7) === 4) {
        t = (
          (AES_SBOX[(t >>> 24) & 0xff] << 24) |
          (AES_SBOX[(t >>> 16) & 0xff] << 16) |
          (AES_SBOX[(t >>> 8) & 0xff] << 8) |
          AES_SBOX[t & 0xff]
        ) >>> 0;
      }
      rk[i] = (rk[i - 8] ^ t) >>> 0;
    }

    const te0 = AES_TE0;
    const te1 = AES_TE1;
    const te2 = AES_TE2;
    const te3 = AES_TE3;

    function encryptBlockWords(w0, w1, w2, w3, out, outOff) {
      let s0 = (w0 ^ rk[0]) >>> 0;
      let s1 = (w1 ^ rk[1]) >>> 0;
      let s2 = (w2 ^ rk[2]) >>> 0;
      let s3 = (w3 ^ rk[3]) >>> 0;
      let t0, t1, t2, t3;

      for (let r = 4; r < 56; r += 4) {
        t0 = (te0[s0 >>> 24] ^ te1[(s1 >>> 16) & 0xff] ^ te2[(s2 >>> 8) & 0xff] ^ te3[s3 & 0xff] ^ rk[r]) >>> 0;
        t1 = (te0[s1 >>> 24] ^ te1[(s2 >>> 16) & 0xff] ^ te2[(s3 >>> 8) & 0xff] ^ te3[s0 & 0xff] ^ rk[r + 1]) >>> 0;
        t2 = (te0[s2 >>> 24] ^ te1[(s3 >>> 16) & 0xff] ^ te2[(s0 >>> 8) & 0xff] ^ te3[s1 & 0xff] ^ rk[r + 2]) >>> 0;
        t3 = (te0[s3 >>> 24] ^ te1[(s0 >>> 16) & 0xff] ^ te2[(s1 >>> 8) & 0xff] ^ te3[s2 & 0xff] ^ rk[r + 3]) >>> 0;
        s0 = t0; s1 = t1; s2 = t2; s3 = t3;
      }

      const o0 = (((AES_SBOX[s0 >>> 24] << 24) | (AES_SBOX[(s1 >>> 16) & 0xff] << 16) | (AES_SBOX[(s2 >>> 8) & 0xff] << 8) | AES_SBOX[s3 & 0xff]) ^ rk[56]) >>> 0;
      const o1 = (((AES_SBOX[s1 >>> 24] << 24) | (AES_SBOX[(s2 >>> 16) & 0xff] << 16) | (AES_SBOX[(s3 >>> 8) & 0xff] << 8) | AES_SBOX[s0 & 0xff]) ^ rk[57]) >>> 0;
      const o2 = (((AES_SBOX[s2 >>> 24] << 24) | (AES_SBOX[(s3 >>> 16) & 0xff] << 16) | (AES_SBOX[(s0 >>> 8) & 0xff] << 8) | AES_SBOX[s1 & 0xff]) ^ rk[58]) >>> 0;
      const o3 = (((AES_SBOX[s3 >>> 24] << 24) | (AES_SBOX[(s0 >>> 16) & 0xff] << 16) | (AES_SBOX[(s1 >>> 8) & 0xff] << 8) | AES_SBOX[s2 & 0xff]) ^ rk[59]) >>> 0;

      out[outOff]      = (o0 >>> 24) & 0xff; out[outOff + 1]  = (o0 >>> 16) & 0xff;
      out[outOff + 2]  = (o0 >>> 8) & 0xff;  out[outOff + 3]  = o0 & 0xff;
      out[outOff + 4]  = (o1 >>> 24) & 0xff; out[outOff + 5]  = (o1 >>> 16) & 0xff;
      out[outOff + 6]  = (o1 >>> 8) & 0xff;  out[outOff + 7]  = o1 & 0xff;
      out[outOff + 8]  = (o2 >>> 24) & 0xff; out[outOff + 9]  = (o2 >>> 16) & 0xff;
      out[outOff + 10] = (o2 >>> 8) & 0xff;  out[outOff + 11] = o2 & 0xff;
      out[outOff + 12] = (o3 >>> 24) & 0xff; out[outOff + 13] = (o3 >>> 16) & 0xff;
      out[outOff + 14] = (o3 >>> 8) & 0xff;  out[outOff + 15] = o3 & 0xff;
    }

    // Hash subkey H = AES_K(0^128) and 4-bit Shoup table M[0..15] (each 4x32-bit words)
    const H = new Uint8Array(16);
    encryptBlockWords(0, 0, 0, 0, H, 0);
    const M = new Uint32Array(64); // 16 entries * 4 words
    // M[8] = H
    M[32] = ((H[0] << 24) | (H[1] << 16) | (H[2] << 8) | H[3]) >>> 0;
    M[33] = ((H[4] << 24) | (H[5] << 16) | (H[6] << 8) | H[7]) >>> 0;
    M[34] = ((H[8] << 24) | (H[9] << 16) | (H[10] << 8) | H[11]) >>> 0;
    M[35] = ((H[12] << 24) | (H[13] << 16) | (H[14] << 8) | H[15]) >>> 0;
    // M[4], M[2], M[1] via right-shift in GF(2^128)
    for (let i = 4; i >= 1; i >>= 1) {
      const p = i * 8;
      const c = i * 4;
      const p0 = M[p], p1 = M[p + 1], p2 = M[p + 2], p3 = M[p + 3];
      const lsb = p3 & 1;
      M[c]     = ((p0 >>> 1) ^ (lsb ? 0xe1000000 : 0)) >>> 0;
      M[c + 1] = ((p1 >>> 1) | ((p0 & 1) << 31)) >>> 0;
      M[c + 2] = ((p2 >>> 1) | ((p1 & 1) << 31)) >>> 0;
      M[c + 3] = ((p3 >>> 1) | ((p2 & 1) << 31)) >>> 0;
    }
    // Fill remaining linear combinations
    for (let i = 2; i < 16; i <<= 1) {
      for (let j = 1; j < i; j++) {
        const d = (i + j) * 4;
        const a = i * 4;
        const b = j * 4;
        M[d]     = (M[a] ^ M[b]) >>> 0;
        M[d + 1] = (M[a + 1] ^ M[b + 1]) >>> 0;
        M[d + 2] = (M[a + 2] ^ M[b + 2]) >>> 0;
        M[d + 3] = (M[a + 3] ^ M[b + 3]) >>> 0;
      }
    }

    function ghashCiphertext(ct) {
      let y0 = 0, y1 = 0, y2 = 0, y3 = 0;

      const words = new Uint32Array(4);
      function mulH() {
        let z0 = 0, z1 = 0, z2 = 0, z3 = 0;
        words[0] = y3; words[1] = y2; words[2] = y1; words[3] = y0;
        for (let wi = 0; wi < 4; wi++) {
          let w = words[wi];
          for (let nib = 0; nib < 8; nib++) {
            const idx = (w & 0xf) * 4;
            z0 = (z0 ^ M[idx]) >>> 0;
            z1 = (z1 ^ M[idx + 1]) >>> 0;
            z2 = (z2 ^ M[idx + 2]) >>> 0;
            z3 = (z3 ^ M[idx + 3]) >>> 0;
            w >>>= 4;
            if (wi < 3 || nib < 7) {
              const rem = z3 & 0xf;
              z3 = ((z3 >>> 4) | (z2 << 28)) >>> 0;
              z2 = ((z2 >>> 4) | (z1 << 28)) >>> 0;
              z1 = ((z1 >>> 4) | (z0 << 28)) >>> 0;
              z0 = ((z0 >>> 4) ^ GHASH_R[rem]) >>> 0;
            }
          }
        }
        y0 = z0; y1 = z1; y2 = z2; y3 = z3;
      }

      const len = ct.length;
      const fullEnd = len - (len & 15);
      let off = 0;
      for (; off < fullEnd; off += 16) {
        y0 = (y0 ^ ((ct[off] << 24) | (ct[off + 1] << 16) | (ct[off + 2] << 8) | ct[off + 3])) >>> 0;
        y1 = (y1 ^ ((ct[off + 4] << 24) | (ct[off + 5] << 16) | (ct[off + 6] << 8) | ct[off + 7])) >>> 0;
        y2 = (y2 ^ ((ct[off + 8] << 24) | (ct[off + 9] << 16) | (ct[off + 10] << 8) | ct[off + 11])) >>> 0;
        y3 = (y3 ^ ((ct[off + 12] << 24) | (ct[off + 13] << 16) | (ct[off + 14] << 8) | ct[off + 15])) >>> 0;
        mulH();
      }
      if (off < len) {
        const tail = new Uint8Array(16);
        tail.set(ct.subarray(off), 0);
        y0 = (y0 ^ ((tail[0] << 24) | (tail[1] << 16) | (tail[2] << 8) | tail[3])) >>> 0;
        y1 = (y1 ^ ((tail[4] << 24) | (tail[5] << 16) | (tail[6] << 8) | tail[7])) >>> 0;
        y2 = (y2 ^ ((tail[8] << 24) | (tail[9] << 16) | (tail[10] << 8) | tail[11])) >>> 0;
        y3 = (y3 ^ ((tail[12] << 24) | (tail[13] << 16) | (tail[14] << 8) | tail[15])) >>> 0;
        mulH();
      }
      // Length block: [64-bit AAD bits = 0][64-bit CT bits]
      const bitLen = len * 8;
      const hi = Math.floor(bitLen / 0x100000000) >>> 0;
      const lo = bitLen >>> 0;
      y2 = (y2 ^ hi) >>> 0;
      y3 = (y3 ^ lo) >>> 0;
      mulH();

      const out = new Uint8Array(16);
      out[0]  = (y0 >>> 24) & 0xff; out[1]  = (y0 >>> 16) & 0xff; out[2]  = (y0 >>> 8) & 0xff; out[3]  = y0 & 0xff;
      out[4]  = (y1 >>> 24) & 0xff; out[5]  = (y1 >>> 16) & 0xff; out[6]  = (y1 >>> 8) & 0xff; out[7]  = y1 & 0xff;
      out[8]  = (y2 >>> 24) & 0xff; out[9]  = (y2 >>> 16) & 0xff; out[10] = (y2 >>> 8) & 0xff; out[11] = y2 & 0xff;
      out[12] = (y3 >>> 24) & 0xff; out[13] = (y3 >>> 16) & 0xff; out[14] = (y3 >>> 8) & 0xff; out[15] = y3 & 0xff;
      return out;
    }

    function gctr(iv, input) {
      const len = input.length;
      const out = new Uint8Array(len);
      const iv0 = ((iv[0] << 24) | (iv[1] << 16) | (iv[2] << 8) | iv[3]) >>> 0;
      const iv1 = ((iv[4] << 24) | (iv[5] << 16) | (iv[6] << 8) | iv[7]) >>> 0;
      const iv2 = ((iv[8] << 24) | (iv[9] << 16) | (iv[10] << 8) | iv[11]) >>> 0;
      let c = 2;
      const ks = new Uint8Array(16);
      for (let off = 0; off < len; off += 16) {
        encryptBlockWords(iv0, iv1, iv2, c, ks, 0);
        c = (c + 1) >>> 0;
        const n = Math.min(16, len - off);
        for (let i = 0; i < n; i++) out[off + i] = input[off + i] ^ ks[i];
      }
      return out;
    }

    function computeTag(iv, ct) {
      const iv0 = ((iv[0] << 24) | (iv[1] << 16) | (iv[2] << 8) | iv[3]) >>> 0;
      const iv1 = ((iv[4] << 24) | (iv[5] << 16) | (iv[6] << 8) | iv[7]) >>> 0;
      const iv2 = ((iv[8] << 24) | (iv[9] << 16) | (iv[10] << 8) | iv[11]) >>> 0;
      const s = new Uint8Array(16);
      encryptBlockWords(iv0, iv1, iv2, 1, s, 0);
      const tag = ghashCiphertext(ct);
      for (let i = 0; i < 16; i++) tag[i] ^= s[i];
      return tag;
    }

    return {
      encrypt(iv, plain) {
        if (iv.length !== 12) throw new Error("AES-GCM requires 12-byte IV");
        const ct = gctr(iv, plain);
        const tag = computeTag(iv, ct);
        const out = new Uint8Array(ct.length + 16);
        out.set(ct, 0);
        out.set(tag, ct.length);
        return out;
      },
      decrypt(iv, ctWithTag) {
        if (iv.length !== 12) throw new Error("AES-GCM requires 12-byte IV");
        if (ctWithTag.length < 16) throw new Error("AES-GCM ciphertext too short");
        const ctLen = ctWithTag.length - 16;
        const ct = ctWithTag.subarray(0, ctLen);
        const expected = computeTag(iv, ct);
        let diff = 0;
        for (let i = 0; i < 16; i++) diff |= expected[i] ^ ctWithTag[ctLen + i];
        if (diff !== 0) throw new Error("AES-GCM authentication failed");
        return gctr(iv, ct);
      },
    };
  }

  async function importRoomKey(raw) {
    if (hasSubtleCrypto()) {
      const key = await crypto.subtle.importKey(
        "raw",
        raw,
        { name: "AES-GCM" },
        false,
        ["encrypt", "decrypt"]
      );
      return { kind: "subtle", key };
    }
    return { kind: "js", cipher: createJsAes256Gcm(raw) };
  }

  async function initCryptoFromHashOrGenerate(isCreator, explicitKeyBase64 = null) {
    state.cryptoKey = null;
    state.keyBase64 = "";
    state.e2eeEnabled = false;
    state.e2eeCompatMode = false;

    if (!hasSubtleCrypto() && !hasRandomValues()) {
      updateSecurityBadge();
      return;
    }

    let keyCandidate = "";
    if (typeof explicitKeyBase64 === "string") {
      keyCandidate = explicitKeyBase64.trim();
    } else if (!isCreator) {
      const hashMatch = window.location.hash.match(/k=([A-Za-z0-9_-]+)/);
      if (hashMatch && hashMatch[1]) {
        keyCandidate = hashMatch[1];
      }
    }

    try {
      if (keyCandidate) {
        const raw = base64UrlToBytes(keyCandidate);
        if (raw.length === 32) {
          state.cryptoKey = await importRoomKey(raw);
          state.keyBase64 = keyCandidate;
          state.e2eeEnabled = true;
        }
      } else if (isCreator) {
        const raw = new Uint8Array(32);
        crypto.getRandomValues(raw);
        state.cryptoKey = await importRoomKey(raw);
        state.keyBase64 = bytesToBase64Url(raw);
        state.e2eeEnabled = true;
      }
    } catch (err) {
      console.warn("[ScanDrop] E2EE init skipped:", err);
      state.cryptoKey = null;
      state.e2eeEnabled = false;
    }
    updateSecurityBadge();
  }

  async function encryptBytes(plainUint8) {
    if (!state.e2eeEnabled || !state.cryptoKey) {
      return { iv: new Uint8Array(0), data: plainUint8 };
    }
    const iv = new Uint8Array(12);
    crypto.getRandomValues(iv);
    if (state.cryptoKey.kind === "js") {
      return { iv, data: state.cryptoKey.cipher.encrypt(iv, plainUint8) };
    }
    const cipherBuf = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv },
      state.cryptoKey.key,
      plainUint8
    );
    return { iv, data: new Uint8Array(cipherBuf) };
  }

  async function decryptBytes(iv, cipherUint8) {
    if (!iv || iv.length === 0) {
      return cipherUint8;
    }
    if (!state.e2eeEnabled || !state.cryptoKey) {
      throw new Error("缺少解密密钥，请通过完整二维码链接进入");
    }
    if (state.cryptoKey.kind === "js") {
      return state.cryptoKey.cipher.decrypt(iv, cipherUint8);
    }
    const plainBuf = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv },
      state.cryptoKey.key,
      cipherUint8
    );
    return new Uint8Array(plainBuf);
  }

  async function encryptTextPayload(plainStr) {
    const plainBytes = encoder.encode(plainStr);
    const { iv, data } = await encryptBytes(plainBytes);
    if (iv.length === 0) {
      return { enc: false, text: plainStr };
    }
    return {
      enc: true,
      iv: bytesToBase64Url(iv),
      data: bytesToBase64Url(data),
    };
  }

  async function decryptTextPayload(payload) {
    if (!payload || !payload.enc) {
      return String(payload?.text || "");
    }
    const plainBytes = await decryptBytes(
      base64UrlToBytes(payload.iv),
      base64UrlToBytes(payload.data)
    );
    return decoder.decode(plainBytes);
  }

  // Binary frame layout:
  // [2B idLen][idBytes][4B chunkIndex][1B ivLen][ivBytes][payloadBytes]
  function packChunkFrame(transferId, chunkIndex, iv, payloadBytes) {
    const idBytes = encoder.encode(transferId);
    const total = 2 + idBytes.length + 4 + 1 + iv.length + payloadBytes.length;
    const buf = new ArrayBuffer(total);
    const view = new DataView(buf);
    const out = new Uint8Array(buf);
    let offset = 0;

    view.setUint16(offset, idBytes.length, false);
    offset += 2;
    out.set(idBytes, offset);
    offset += idBytes.length;
    view.setUint32(offset, chunkIndex, false);
    offset += 4;
    view.setUint8(offset, iv.length);
    offset += 1;
    out.set(iv, offset);
    offset += iv.length;
    out.set(payloadBytes, offset);

    return buf;
  }

  function unpackChunkFrame(arrayBuffer) {
    const view = new DataView(arrayBuffer);
    const bytes = new Uint8Array(arrayBuffer);
    let offset = 0;

    const idLen = view.getUint16(offset, false);
    offset += 2;
    const transferId = decoder.decode(bytes.subarray(offset, offset + idLen));
    offset += idLen;
    const chunkIndex = view.getUint32(offset, false);
    offset += 4;
    const ivLen = view.getUint8(offset);
    offset += 1;
    const iv = bytes.subarray(offset, offset + ivLen);
    offset += ivLen;
    const payload = bytes.subarray(offset);

    return { transferId, chunkIndex, iv, payload };
  }

  // -------------------------
  // QR & Room Setup
  // -------------------------

  function renderQr(url) {
    if (typeof window.qrcode !== "function") {
      dom.qrStage.textContent = "二维码模块未加载";
      return;
    }
    const qr = window.qrcode(0, "M");
    qr.addData(url);
    qr.make();
    const count = qr.getModuleCount();
    const margin = 2;
    const size = count + margin * 2;
    let path = "";
    for (let r = 0; r < count; r++) {
      for (let c = 0; c < count; c++) {
        if (qr.isDark(r, c)) {
          path += `M${c + margin},${r + margin}h1v1h-1z`;
        }
      }
    }
    dom.qrStage.innerHTML = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}" shape-rendering="crispEdges" role="img" aria-label="扫码连接二维码">
      <rect width="${size}" height="${size}" fill="#ffffff"/>
      <path d="${path}" fill="#181a1c"/>
    </svg>`;
  }

  function updateSecurityBadge() {
    if (state.e2eeEnabled) {
      dom.securityNote.classList.add("encrypted");
      dom.securityIcon.textContent = "🛡️";
      dom.securityText.textContent = "已启用端到端加密（AES-256），中转不存文件也看不到内容";
    } else if (state.e2eeCompatMode) {
      dom.securityNote.classList.remove("encrypted");
      dom.securityIcon.textContent = "⚡";
      dom.securityText.textContent = "已切换房间码兼容直传模式（实时透传、不落盘保存）";
    } else {
      dom.securityNote.classList.remove("encrypted");
      dom.securityIcon.textContent = "⚡";
      dom.securityText.textContent = "直连私有服务器中转，文件仅实时透传、不落盘保存";
    }
  }

  function refreshRoomShareUrl() {
    const hashPart = state.keyBase64 ? `#k=${state.keyBase64}` : "";
    const shareUrl = `${window.location.origin}${window.location.pathname}?room=${encodeURIComponent(
      state.roomId
    )}${hashPart}`;
    state.shareUrl = shareUrl;
    window.history.replaceState(null, "", `?room=${encodeURIComponent(state.roomId)}${hashPart}`);
    dom.roomCodeText.textContent = state.roomId;
    renderQr(shareUrl);
  }

  function parseRoomInput(rawInput) {
    const trimmed = String(rawInput || "").trim();
    if (!trimmed) return { error: "请输入房间码或粘贴房间链接" };

    let roomRaw = trimmed;
    let keyBase64 = "";

    // Support pasting full share URL or query/hash fragments
    if (/^https?:\/\//i.test(trimmed) || trimmed.includes("?room=") || trimmed.includes("#k=")) {
      try {
        const parsedUrl = /^https?:\/\//i.test(trimmed)
          ? new URL(trimmed)
          : new URL(trimmed, window.location.origin + window.location.pathname);
        const paramRoom = parsedUrl.searchParams.get("room");
        if (paramRoom) roomRaw = paramRoom;
        const hashMatch = (parsedUrl.hash || "").match(/k=([A-Za-z0-9_-]+)/);
        if (hashMatch && hashMatch[1]) keyBase64 = hashMatch[1];
      } catch {
        // Fall through to plain room code parsing
      }
    }

    const cleanedRoom = roomRaw
      .trim()
      .replace(/[^a-zA-Z0-9_-]/g, "")
      .toLowerCase()
      .slice(0, 48);

    if (cleanedRoom.length < 4) {
      return { error: "房间码至少 4 位（仅支持字母、数字、-、_）" };
    }
    return { roomId: cleanedRoom, keyBase64 };
  }

  function sendCryptoHello(targetClientId = null, isReply = false) {
    const payload = {
      type: "crypto-hello",
      e2ee: Boolean(state.e2eeEnabled && state.cryptoKey),
      keyFp: state.keyBase64 ? state.keyBase64.slice(0, 8) : "",
      reply: Boolean(isReply),
    };
    if (targetClientId) payload.to = targetClientId;
    sendJson(payload);
  }

  function downgradeToCompatRelay(reasonToast) {
    if (!state.e2eeEnabled) return;
    state.e2eeEnabled = false;
    state.cryptoKey = null;
    state.keyBase64 = "";
    state.e2eeCompatMode = true;
    updateSecurityBadge();
    refreshRoomShareUrl();
    if (reasonToast) showToast(reasonToast);
  }

  function createEmptyP2pDiag() {
    return {
      startedAt: Date.now(),
      localHost: 0,
      localMdns: 0,
      localIpv6: 0,
      localSrflx: 0,
      localSymmetric: false,
      localMultiIpPool: false,
      remoteHost: 0,
      remoteMdns: 0,
      remoteIpv6: 0,
      remoteSrflx: 0,
      remoteSymmetric: false,
      remoteMultiIpPool: false,
      localSrflxByRport: new Map(),
      remoteSrflxByRport: new Map(),
      localSrflxByPort: new Map(), // `${raddr}:${rport}:${extPort}` -> { ips: Set, entries: [], predictedIps: Set }
      remoteSrflxByPort: new Map(),
    };
  }

  function isPrivateOrLocalIp(addr) {
    const ip = String(addr || "").trim().toLowerCase();
    if (!ip) return false;
    if (ip.endsWith(".local")) return true;
    if (
      ip.startsWith("10.") ||
      ip.startsWith("192.168.") ||
      ip.startsWith("169.254.") ||
      /^172\.(1[6-9]|2\d|3[01])\./.test(ip)
    ) {
      return true;
    }
    if (ip.startsWith("fe80:") || ip.startsWith("fc") || ip.startsWith("fd") || ip === "::1") {
      return true;
    }
    return false;
  }

  function isTailscaleIp(addr) {
    const ip = String(addr || "").trim();
    return /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(ip);
  }

  function isGlobalIpv6(addr) {
    const ip = String(addr || "").trim().toLowerCase();
    return ip.includes(":") && /^[23][0-9a-f]{0,3}:/.test(ip);
  }

  function summarizeFallbackReason(diag) {
    if (!diag) return "跨网穿透未通";
    if (diag.localMultiIpPool || diag.remoteMultiIpPool) {
      return "多出口 IP 池 NAT（无公网 IPv6）";
    }
    if (diag.localSymmetric || diag.remoteSymmetric) {
      return "检测到对称型 NAT";
    }
    if (
      diag.localSrflx === 0 &&
      diag.remoteSrflx === 0 &&
      diag.localIpv6 === 0 &&
      diag.remoteIpv6 === 0
    ) {
      return "UDP / STUN 受限";
    }
    if (
      (diag.localSrflx === 0 || diag.remoteSrflx === 0) &&
      (diag.localIpv6 === 0 || diag.remoteIpv6 === 0)
    ) {
      return "一侧 UDP / STUN 受限";
    }
    if (
      diag.localMdns > 0 &&
      diag.remoteMdns > 0 &&
      diag.localHost === diag.localMdns &&
      diag.remoteHost === diag.remoteMdns
    ) {
      return "局域网隔离或 mDNS 受限";
    }
    return "跨网防火墙或 NAT 限制";
  }

  function recordCandidateTelemetry(candidateObj, isLocal, remoteId, sid) {
    const diag = state.p2p.diag;
    if (!diag || !candidateObj || !candidateObj.candidate) return;
    const candStr = String(candidateObj.candidate);

    const hostMatch = candStr.match(/^candidate:\S+\s+\d+\s+\S+\s+\d+\s+(\S+)\s+\d+\s+typ\s+host\b/i);
    if (hostMatch) {
      const addr = hostMatch[1];
      if (isLocal) {
        diag.localHost += 1;
        if (addr.endsWith(".local")) diag.localMdns += 1;
        if (isGlobalIpv6(addr)) diag.localIpv6 += 1;
      } else {
        diag.remoteHost += 1;
        if (addr.endsWith(".local")) diag.remoteMdns += 1;
        if (isGlobalIpv6(addr)) diag.remoteIpv6 += 1;
      }
      return;
    }

    const srflxMatch = candStr.match(
      /^(candidate:)(\S+)(\s+\d+\s+udp\s+)(\d+)(\s+)([0-9a-fA-F:.]+)(\s+)(\d+)(\s+typ\s+srflx\s+raddr\s+)(\S+)(\s+rport\s+)(\d+)(.*)$/i
    );
    if (!srflxMatch) return;

    const extIp = srflxMatch[6];
    const extPort = Number(srflxMatch[8]);
    const raddr = srflxMatch[10];
    const rport = srflxMatch[12];
    if (!Number.isInteger(extPort) || extPort < 1024 || extPort > 65535) return;

    const isV6 = isGlobalIpv6(extIp);
    if (isLocal) {
      diag.localSrflx += 1;
      if (isV6) diag.localIpv6 += 1;
    } else {
      diag.remoteSrflx += 1;
      if (isV6) diag.remoteIpv6 += 1;
    }
    if (isV6) return;

    // Track Multi-IP NAT Pool (same fixed external port across multiple rotating public IPv4s, e.g. campus/enterprise ECMP NAT)
    const portMap = isLocal ? diag.localSrflxByPort : diag.remoteSrflxByPort;
    const portKey = `${raddr}:${rport}:${extPort}`;
    let pEntry = portMap.get(portKey);
    if (!pEntry) {
      pEntry = {
        ips: new Set(),
        predictedIps: new Set(),
        match: srflxMatch,
        sdpMid: candidateObj.sdpMid,
        sdpMLineIndex: candidateObj.sdpMLineIndex,
      };
      portMap.set(portKey, pEntry);
    }
    pEntry.ips.add(extIp);

    if (pEntry.ips.size >= 2) {
      if (isLocal) {
        diag.localMultiIpPool = true;
        if (remoteId && sid && state.p2p.sid === sid && pEntry.predictedIps.size < 16) {
          // Group observed IPs by /24 prefix and predict nearby pool neighbors at the same fixed port
          const byPrefix = new Map();
          for (const ip of pEntry.ips) {
            const parts = ip.split(".");
            if (parts.length !== 4) continue;
            const prefix = `${parts[0]}.${parts[1]}.${parts[2]}`;
            const last = Number(parts[3]);
            if (!Number.isInteger(last)) continue;
            if (!byPrefix.has(prefix)) byPrefix.set(prefix, []);
            byPrefix.get(prefix).push(last);
          }

          const toPredict = [];
          for (const [prefix, lasts] of byPrefix.entries()) {
            const sorted = lasts.sort((a, b) => a - b);
            const lo = Math.max(1, sorted[0] - 2);
            const hi = Math.min(254, sorted[sorted.length - 1] + 3);
            for (let oct = lo; oct <= hi; oct++) {
              const candIp = `${prefix}.${oct}`;
              if (!pEntry.ips.has(candIp) && !pEntry.predictedIps.has(candIp)) {
                toPredict.push(candIp);
              }
            }
          }

          const m = pEntry.match;
          const basePrio = Number(m[4]) || 1677729535;
          for (const candIp of toPredict) {
            if (pEntry.predictedIps.size >= 16) break;
            pEntry.predictedIps.add(candIp);
            const prio = Math.max(1000, basePrio - 60000 - pEntry.predictedIps.size * 10);
            const safeFound = candIp.replace(/\./g, "");
            const predCand = `${m[1]}pool${safeFound}${m[3]}${prio}${m[5]}${candIp}${m[7]}${extPort}${m[9]}${m[10]}${m[11]}${m[12]}${m[13]}`;
            sendJson({
              type: "rtc-ice",
              to: remoteId,
              sid,
              candidate: {
                candidate: predCand,
                sdpMid: pEntry.sdpMid,
                sdpMLineIndex: pEntry.sdpMLineIndex,
              },
            });
          }
        }
      } else {
        diag.remoteMultiIpPool = true;
      }
    }

    const map = isLocal ? diag.localSrflxByRport : diag.remoteSrflxByRport;
    const key = `${raddr}:${rport}:${extIp}`;
    let entry = map.get(key);
    if (!entry) {
      entry = {
        ports: new Set(),
        predictedSent: false,
        match: srflxMatch,
        sdpMid: candidateObj.sdpMid,
        sdpMLineIndex: candidateObj.sdpMLineIndex,
      };
      map.set(key, entry);
    }
    entry.ports.add(extPort);

    if (entry.ports.size >= 2) {
      if (isLocal) {
        diag.localSymmetric = true;
        // First-principles sequential Symmetric NAT port-stride prediction:
        // Help Port-Restricted Cone remote peers open their firewall to the next few mapped ports.
        if (!entry.predictedSent && remoteId && sid && state.p2p.sid === sid) {
          const sorted = Array.from(entry.ports).sort((a, b) => a - b);
          const diffs = [];
          for (let i = 1; i < sorted.length; i++) {
            const d = sorted[i] - sorted[i - 1];
            if (d > 0) diffs.push(d);
          }
          const stride = diffs.length > 0 ? Math.min(...diffs) : 1;
          if (stride >= 1 && stride <= 16) {
            entry.predictedSent = true;
            const minP = sorted[0];
            const maxP = sorted[sorted.length - 1];
            const predictedPorts = new Set([
              maxP + stride,
              maxP + stride * 2,
              maxP + 1,
              maxP + 2,
              maxP + 3,
              maxP + 4,
              minP - stride,
              minP - 1,
            ]);
            const m = entry.match;
            const basePrio = Number(m[4]) || 1677729535;
            let idx = 0;
            for (const p of predictedPorts) {
              if (idx >= 8) break;
              if (p < 1024 || p > 65535 || entry.ports.has(p)) continue;
              const prio = Math.max(1000, basePrio - 50000 - idx * 10);
              const predCand = `${m[1]}pred${p}${m[3]}${prio}${m[5]}${m[6]}${m[7]}${p}${m[9]}${m[10]}${m[11]}${m[12]}${m[13]}`;
              sendJson({
                type: "rtc-ice",
                to: remoteId,
                sid,
                candidate: {
                  candidate: predCand,
                  sdpMid: entry.sdpMid,
                  sdpMLineIndex: entry.sdpMLineIndex,
                },
              });
              idx += 1;
            }
          }
        }
      } else {
        diag.remoteSymmetric = true;
      }
    }
  }

  function updateRouteBadge() {
    if (!dom.routeNote || !dom.routeText) return;
    dom.routeNote.classList.remove("waiting", "probing", "p2p", "relay", "clickable");
    dom.routeNote.removeAttribute("title");

    const remotes = getRemotePeers();
    if (!state.wsConnected) {
      dom.routeNote.classList.add("waiting");
      dom.routeText.textContent = "正在连接信令服务器...";
      return;
    }
    if (remotes.length === 0) {
      dom.routeNote.classList.add("waiting");
      dom.routeText.textContent = "等待对方加入后自动探测 P2P 直连";
      return;
    }

    const visualStatus =
      state.p2p.status === "probing" && state.p2p.silentBg ? "relay" : state.p2p.status;

    switch (visualStatus) {
      case "p2p-lan":
        dom.routeNote.classList.add("p2p");
        dom.routeText.textContent = "P2P 局域网直连（内网满速，不走服务器流量）";
        break;
      case "p2p-ts":
        dom.routeNote.classList.add("p2p");
        dom.routeText.textContent = "P2P Tailscale 直连（点对点加密隧道，不走服务器流量）";
        break;
      case "p2p-ipv6":
        dom.routeNote.classList.add("p2p");
        dom.routeText.textContent = "P2P IPv6 直连（跳过 NAT，不走服务器流量）";
        break;
      case "p2p-wan":
        dom.routeNote.classList.add("p2p");
        dom.routeText.textContent = "P2P 跨网直连（打洞成功，不走服务器流量）";
        break;
      case "probing":
        dom.routeNote.classList.add("probing");
        dom.routeText.textContent = "正在探测 P2P 直连（当前服务器中转已可用）";
        break;
      case "multi":
        dom.routeNote.classList.add("relay");
        dom.routeText.textContent = "服务器中转模式（多人房间自动广播）";
        break;
      case "unsupported":
        dom.routeNote.classList.add("relay");
        dom.routeText.textContent = "服务器中转模式（当前浏览器不支持 WebRTC）";
        break;
      default: {
        dom.routeNote.classList.add("relay", "clickable");
        dom.routeNote.title = "后台会自动静默重试，点击可立即重测 P2P";
        const reason = state.p2p.fallbackReason || "跨网穿透未通";
        dom.routeText.textContent = `服务器中转保底（${reason} · 后台自动重探，点此立即重试）`;
        break;
      }
    }
  }

  function getShortRouteLabel() {
    const visualStatus =
      state.p2p.status === "probing" && state.p2p.silentBg ? "relay" : state.p2p.status;
    switch (visualStatus) {
      case "p2p-lan":
        return "P2P 局域网";
      case "p2p-ts":
        return "P2P Tailscale";
      case "p2p-ipv6":
        return "P2P IPv6";
      case "p2p-wan":
        return "P2P 直连";
      case "probing":
        return "探测 P2P...";
      default:
        return "服务器中转";
    }
  }

  function updateConnectionUi() {
    const remotes = getRemotePeers();
    dom.connPill.classList.remove("online", "waiting", "offline");

    if (!state.wsConnected) {
      dom.connPill.classList.add("offline");
      dom.connText.textContent = "正在重连...";
    } else if (remotes.length > 0) {
      dom.connPill.classList.add("online");
      if (state.p2p.peerNoRtc) {
        dom.connText.textContent = "已直连电脑 · 端到端加密";
      } else {
        const names = remotes.map((p) => p.device).join("、");
        dom.connText.textContent = `${names} · ${getShortRouteLabel()}`;
      }
    } else {
      dom.connPill.classList.add("waiting");
      dom.connText.textContent =
        state.deviceKind === "mobile" ? "等待电脑页面在线" : "等待手机扫码";
    }

    updateRouteBadge();

    // Render peer list chips
    dom.peerList.innerHTML = "";
    if (state.peers.length === 0) {
      dom.peerList.innerHTML = `<span class="peer-chip is-self">正在连接房间...</span>`;
      return;
    }
    for (const peer of state.peers) {
      const chip = document.createElement("span");
      const isSelf = peer.clientId === state.clientId;
      chip.className = `peer-chip${isSelf ? " is-self" : ""}`;
      const icon = peer.kind === "mobile" ? "📱" : "💻";
      chip.textContent = `${icon} ${peer.device}${isSelf ? "（本机）" : ""}`;
      dom.peerList.appendChild(chip);
    }
  }

  // -------------------------
  // WebRTC P2P Direct Transport (First-Principles Hole Punching + Seamless WS Fallback)
  // -------------------------

  function wakeAllOutgoingWaiters() {
    for (const tracker of state.outgoingAckWaiters.values()) {
      const waiters = tracker.waiters.splice(0, tracker.waiters.length);
      for (const resolve of waiters) resolve();
    }
  }

  function isP2pOpen() {
    const remotes = getRemotePeers();
    return Boolean(
      state.p2p.dc &&
        state.p2p.dc.readyState === "open" &&
        remotes.length === 1 &&
        remotes[0].clientId === state.p2p.peerId
    );
  }

  function scheduleBackgroundP2pProbe(customDelayMs = null) {
    clearTimeout(state.p2p.bgTimer);
    state.p2p.bgTimer = null;

    if (!state.wsConnected || !state.p2p.supported || state.p2p.status !== "relay") return;
    const remotes = getRemotePeers();
    if (remotes.length !== 1) return;
    const remote = remotes[0];

    // Only the deterministic initiator drives periodic background backoff probes (zero glare)
    if (!state.clientId || state.clientId >= remote.clientId) return;

    const stepIdx = Math.min(state.p2p.bgStep, P2P_BG_BACKOFF_MS.length - 1);
    const delayMs = customDelayMs !== null ? customDelayMs : P2P_BG_BACKOFF_MS[stepIdx];

    state.p2p.bgTimer = setTimeout(() => {
      state.p2p.bgTimer = null;
      const curRemotes = getRemotePeers();
      if (
        !state.wsConnected ||
        !state.p2p.supported ||
        isP2pOpen() ||
        state.p2p.status !== "relay" ||
        curRemotes.length !== 1 ||
        curRemotes[0].clientId !== remote.clientId
      ) {
        return;
      }

      // Guardrail 1: Pause while tab is hidden/backgrounded (zero battery drain while screen off)
      if (document.visibilityState !== "visible") {
        return;
      }

      // Guardrail 2: Never compete with an active WS file transfer; defer briefly
      if (state.sending || state.incomingTransfers.size > 0) {
        scheduleBackgroundP2pProbe(15000);
        return;
      }

      state.p2p.bgStep = Math.min(state.p2p.bgStep + 1, P2P_BG_BACKOFF_MS.length - 1);
      requestP2pReprobe({ manual: false, silent: true });
    }, delayMs);
  }

  function teardownP2p(nextStatus = "idle", options = {}) {
    const {
      preservePeerId = false,
      notifyPeer = false,
      keepRetryCount = false,
      keepBgStep = false,
      silentBg = false,
    } = options;
    const prevPeerId = state.p2p.peerId;
    const prevSid = state.p2p.sid;

    if (nextStatus === "relay") {
      if (state.p2p.diag) {
        state.p2p.fallbackReason = summarizeFallbackReason(state.p2p.diag);
      }
    } else if (nextStatus === "idle" || (nextStatus === "probing" && !silentBg)) {
      state.p2p.fallbackReason = "";
    }

    clearTimeout(state.p2p.connectTimer);
    clearTimeout(state.p2p.disconnectTimer);
    clearTimeout(state.p2p.retryTimer);
    clearTimeout(state.p2p.bgTimer);
    clearTimeout(state.p2p.statsTimer);
    state.p2p.connectTimer = null;
    state.p2p.disconnectTimer = null;
    state.p2p.retryTimer = null;
    state.p2p.bgTimer = null;
    state.p2p.statsTimer = null;

    if (notifyPeer && prevPeerId && prevSid && state.wsConnected) {
      sendJson({ type: "rtc-bye", to: prevPeerId, sid: prevSid });
    }

    if (state.p2p.dc) {
      try {
        state.p2p.dc.onopen = null;
        state.p2p.dc.onmessage = null;
        state.p2p.dc.onclose = null;
        state.p2p.dc.onerror = null;
        state.p2p.dc.close();
      } catch {
        // ignore
      }
      state.p2p.dc = null;
    }

    if (state.p2p.pc) {
      try {
        state.p2p.pc.onicecandidate = null;
        state.p2p.pc.oniceconnectionstatechange = null;
        state.p2p.pc.onconnectionstatechange = null;
        state.p2p.pc.ondatachannel = null;
        state.p2p.pc.close();
      } catch {
        // ignore
      }
      state.p2p.pc = null;
    }

    state.p2p.sid = "";
    state.p2p.pendingRemoteIce = [];
    state.p2p.remoteDescSet = false;
    state.p2p.silentBg = Boolean(nextStatus === "probing" && silentBg);
    if (!preservePeerId) {
      state.p2p.peerId = "";
    }
    if (!keepRetryCount) {
      state.p2p.autoRetryCount = 0;
    }
    if (!keepBgStep) {
      state.p2p.bgStep = 0;
    }
    state.p2p.status = nextStatus;

    wakeAllOutgoingWaiters();
    updateConnectionUi();

    if (nextStatus === "relay") {
      scheduleBackgroundP2pProbe();
    }
  }

  function scheduleP2pTimeout(sid, silent = false) {
    clearTimeout(state.p2p.connectTimer);
    const timeoutMs = silent ? P2P_BG_PROBE_TIMEOUT_MS : P2P_CONNECT_TIMEOUT_MS;
    state.p2p.connectTimer = setTimeout(() => {
      if (state.p2p.sid === sid && !isP2pOpen()) {
        teardownP2p("relay", { preservePeerId: true, keepBgStep: true });
      }
    }, timeoutMs);
  }

  function handleP2pEarlyFailure(sid, remoteId) {
    if (state.p2p.sid !== sid) return;
    const canRetry =
      !isP2pOpen() &&
      !state.p2p.silentBg &&
      state.wsConnected &&
      state.p2p.autoRetryCount < P2P_MAX_AUTO_RETRIES &&
      getRemotePeers().length === 1 &&
      getRemotePeers()[0].clientId === remoteId &&
      state.clientId &&
      state.clientId < remoteId;

    if (canRetry) {
      state.p2p.autoRetryCount += 1;
      teardownP2p("probing", { preservePeerId: true, keepRetryCount: true });
      state.p2p.retryTimer = setTimeout(() => {
        if (
          state.wsConnected &&
          state.p2p.status === "probing" &&
          getRemotePeers().length === 1 &&
          getRemotePeers()[0].clientId === remoteId
        ) {
          void startP2pOffer(remoteId);
        }
      }, 1400);
      return;
    }

    teardownP2p("relay", { preservePeerId: true, keepBgStep: true });
  }

  async function detectP2pRouteType(pc, sid) {
    if (!pc || state.p2p.sid !== sid || !isP2pOpen()) return;
    try {
      const stats = await pc.getStats();
      if (state.p2p.sid !== sid || !isP2pOpen()) return;

      let selectedPair = null;
      let selectedPairId = "";
      stats.forEach((report) => {
        if (report.type === "transport" && report.selectedCandidatePairId) {
          selectedPairId = report.selectedCandidatePairId;
        }
      });
      if (selectedPairId) {
        selectedPair = stats.get(selectedPairId) || null;
      }
      if (!selectedPair) {
        stats.forEach((report) => {
          if (report.type === "candidate-pair" && report.state === "succeeded") {
            if (!selectedPair || report.nominated) {
              selectedPair = report;
            }
          }
        });
      }

      let route = "p2p-wan";
      if (selectedPair) {
        const local = stats.get(selectedPair.localCandidateId);
        const remote = stats.get(selectedPair.remoteCandidateId);
        const localAddr = local?.address || local?.ip || "";
        const remoteAddr = remote?.address || remote?.ip || "";

        if (isTailscaleIp(localAddr) || isTailscaleIp(remoteAddr)) {
          route = "p2p-ts";
        } else if (isGlobalIpv6(localAddr) && isGlobalIpv6(remoteAddr)) {
          route = "p2p-ipv6";
        } else if (
          local &&
          remote &&
          local.candidateType === "host" &&
          remote.candidateType === "host"
        ) {
          route = "p2p-lan";
        }
      }

      if (state.p2p.sid === sid && isP2pOpen()) {
        state.p2p.status = route;
        updateConnectionUi();
      }
    } catch {
      if (state.p2p.sid === sid && isP2pOpen() && state.p2p.status === "probing") {
        state.p2p.status = "p2p-wan";
        updateConnectionUi();
      }
    }
  }

  function createPeerConnection(remoteId, sid) {
    const pc = new RTCPeerConnection({
      iceServers: RTC_ICE_SERVERS,
      iceCandidatePoolSize: 4,
      bundlePolicy: "max-bundle",
    });
    state.p2p.pc = pc;
    state.p2p.peerId = remoteId;
    state.p2p.sid = sid;
    state.p2p.pendingRemoteIce = [];
    state.p2p.remoteDescSet = false;
    state.p2p.diag = createEmptyP2pDiag();

    pc.onicecandidate = (event) => {
      if (state.p2p.sid !== sid) return;
      if (event.candidate) {
        sendJson({
          type: "rtc-ice",
          to: remoteId,
          sid,
          candidate: event.candidate,
        });
        recordCandidateTelemetry(event.candidate, true, remoteId, sid);
      } else {
        // RFC 8838 Trickle ICE end-of-candidates signal for faster pair completion
        sendJson({
          type: "rtc-ice",
          to: remoteId,
          sid,
          candidate: null,
        });
      }
    };

    const handleStateChange = () => {
      if (state.p2p.sid !== sid) return;
      const st = pc.connectionState || "";
      const ice = pc.iceConnectionState || "";

      if (ice === "connected" || ice === "completed" || st === "connected") {
        clearTimeout(state.p2p.disconnectTimer);
        state.p2p.disconnectTimer = null;
        return;
      }

      if (ice === "disconnected" || st === "disconnected") {
        if (!state.p2p.disconnectTimer) {
          state.p2p.disconnectTimer = setTimeout(() => {
            if (state.p2p.sid !== sid) return;
            const curIce = pc.iceConnectionState || "";
            const curSt = pc.connectionState || "";
            if (curIce !== "connected" && curIce !== "completed" && curSt !== "connected") {
              teardownP2p("relay", { preservePeerId: true });
            }
          }, P2P_DISCONNECTED_GRACE_MS);
        }
        return;
      }

      if (st === "failed" || st === "closed" || ice === "failed" || ice === "closed") {
        handleP2pEarlyFailure(sid, remoteId);
      }
    };

    pc.onconnectionstatechange = handleStateChange;
    pc.oniceconnectionstatechange = handleStateChange;
    return pc;
  }

  function attachDataChannel(dc, sid) {
    if (state.p2p.sid !== sid) {
      try {
        dc.close();
      } catch {
        // ignore
      }
      return;
    }

    dc.binaryType = "arraybuffer";
    state.p2p.dc = dc;

    dc.onopen = () => {
      if (state.p2p.sid !== sid) return;
      const wasSilentUpgrade = state.p2p.silentBg;
      clearTimeout(state.p2p.connectTimer);
      clearTimeout(state.p2p.disconnectTimer);
      clearTimeout(state.p2p.bgTimer);
      state.p2p.connectTimer = null;
      state.p2p.disconnectTimer = null;
      state.p2p.bgTimer = null;
      state.p2p.silentBg = false;
      state.p2p.bgStep = 0;
      state.p2p.autoRetryCount = 0;
      state.p2p.fallbackReason = "";
      state.p2p.status = "p2p-wan";
      updateConnectionUi();
      if (wasSilentUpgrade) {
        showToast("已自动升级为 P2P 直连");
      }
      void detectP2pRouteType(state.p2p.pc, sid);
      clearTimeout(state.p2p.statsTimer);
      state.p2p.statsTimer = setTimeout(() => {
        void detectP2pRouteType(state.p2p.pc, sid);
      }, 900);
    };

    dc.onmessage = (event) => {
      if (state.p2p.sid !== sid) return;
      if (typeof event.data === "string") {
        void handleTextMessage(event.data, "p2p");
      } else if (event.data instanceof ArrayBuffer) {
        void handleBinaryChunk(event.data, "p2p");
      } else if (event.data instanceof Blob) {
        void event.data.arrayBuffer().then((buf) => handleBinaryChunk(buf, "p2p"));
      }
    };

    dc.onclose = () => {
      if (state.p2p.sid !== sid) return;
      teardownP2p("relay", { preservePeerId: true });
    };

    dc.onerror = () => {
      if (state.p2p.sid !== sid) return;
      teardownP2p("relay", { preservePeerId: true });
    };
  }

  async function addRemoteIceSafely(pc, candidate) {
    try {
      if (candidate === null) {
        await pc.addIceCandidate(null);
      } else {
        await pc.addIceCandidate(new RTCIceCandidate(candidate));
      }
    } catch {
      // Ignore browser-rejected or stale candidate
    }
  }

  async function drainPendingRemoteIce(sid) {
    if (!state.p2p.pc || state.p2p.sid !== sid || !state.p2p.remoteDescSet) return;
    const queue = state.p2p.pendingRemoteIce.splice(0, state.p2p.pendingRemoteIce.length);
    for (const candidate of queue) {
      await addRemoteIceSafely(state.p2p.pc, candidate);
    }
  }

  async function startP2pOffer(remoteId, silent = false) {
    const sid = randomId(6);
    try {
      const pc = createPeerConnection(remoteId, sid);
      const dc = pc.createDataChannel("scandrop", { ordered: true });
      attachDataChannel(dc, sid);
      scheduleP2pTimeout(sid, silent);

      const offer = await pc.createOffer();
      if (state.p2p.sid !== sid) return;
      await pc.setLocalDescription(offer);
      sendJson({
        type: "rtc-offer",
        to: remoteId,
        sid,
        silent: Boolean(silent),
        sdp: pc.localDescription,
      });
    } catch {
      if (state.p2p.sid === sid) {
        teardownP2p("relay", { preservePeerId: true, keepBgStep: true });
      }
    }
  }

  async function handleRtcOffer(msg) {
    if (!state.p2p.supported || !msg.from || !msg.sdp || !msg.sid) return;
    const remotes = getRemotePeers();
    if (remotes.length !== 1 || remotes[0].clientId !== msg.from) return;

    const silent = Boolean(msg.silent && state.p2p.status === "relay");
    teardownP2p("probing", {
      preservePeerId: false,
      keepRetryCount: true,
      keepBgStep: silent,
      silentBg: silent,
    });
    const sid = String(msg.sid);
    try {
      const pc = createPeerConnection(msg.from, sid);
      pc.ondatachannel = (ev) => attachDataChannel(ev.channel, sid);
      scheduleP2pTimeout(sid, silent);

      await pc.setRemoteDescription(new RTCSessionDescription(msg.sdp));
      if (state.p2p.sid !== sid) return;
      state.p2p.remoteDescSet = true;
      await drainPendingRemoteIce(sid);

      const answer = await pc.createAnswer();
      if (state.p2p.sid !== sid) return;
      await pc.setLocalDescription(answer);
      sendJson({
        type: "rtc-answer",
        to: msg.from,
        sid,
        sdp: pc.localDescription,
      });
    } catch {
      if (state.p2p.sid === sid) {
        teardownP2p("relay", { preservePeerId: true, keepBgStep: true });
      }
    }
  }

  async function handleRtcAnswer(msg) {
    if (!state.p2p.pc || !msg.sdp || msg.sid !== state.p2p.sid || msg.from !== state.p2p.peerId) {
      return;
    }
    try {
      await state.p2p.pc.setRemoteDescription(new RTCSessionDescription(msg.sdp));
      if (state.p2p.sid !== msg.sid) return;
      state.p2p.remoteDescSet = true;
      await drainPendingRemoteIce(msg.sid);
    } catch {
      if (state.p2p.sid === msg.sid) {
        teardownP2p("relay", { preservePeerId: true });
      }
    }
  }

  async function handleRtcIce(msg) {
    if (!state.p2p.pc || msg.sid !== state.p2p.sid || msg.from !== state.p2p.peerId) {
      return;
    }
    if (msg.candidate && typeof msg.candidate === "object") {
      recordCandidateTelemetry(msg.candidate, false, msg.from, msg.sid);
    }
    if (!state.p2p.remoteDescSet) {
      state.p2p.pendingRemoteIce.push(msg.candidate === undefined ? null : msg.candidate);
      return;
    }
    await addRemoteIceSafely(state.p2p.pc, msg.candidate === undefined ? null : msg.candidate);
  }

  function requestP2pReprobe(options = {}) {
    const manual = typeof options === "boolean" ? options : Boolean(options.manual);
    const silent = typeof options === "boolean" ? !options : Boolean(options.silent);
    const resetBackoff = Boolean(manual || options.resetBackoff);

    if (!state.wsConnected || !state.p2p.supported) return;
    const remotes = getRemotePeers();
    if (remotes.length !== 1) return;
    if (isP2pOpen()) return;
    if (state.p2p.status === "probing" && !manual) return;
    if (!manual && (state.sending || state.incomingTransfers.size > 0)) return;

    const now = Date.now();
    if (!manual && now - state.p2p.lastReprobeAt < P2P_EVENT_REPROBE_COOLDOWN_MS) {
      return;
    }
    state.p2p.lastReprobeAt = now;
    if (resetBackoff) {
      state.p2p.bgStep = 0;
    }
    const remote = remotes[0];

    if (manual) {
      showToast("正在重新探测 P2P 直连...");
    }

    if (state.clientId && state.clientId < remote.clientId) {
      reconcileP2pPeer(true, { silent });
    } else {
      reconcileP2pPeer(true, { silent });
      sendJson({ type: "rtc-reprobe", to: remote.clientId, silent });
    }
  }

  function reconcileP2pPeer(forceRetry = false, options = {}) {
    const { silent = false } = options;
    if (!state.wsConnected) {
      teardownP2p("idle");
      return;
    }
    if (!state.p2p.supported) {
      teardownP2p("unsupported");
      return;
    }
    if (state.p2p.peerNoRtc) {
      teardownP2p("relay");
      return;
    }

    const remotes = getRemotePeers();
    if (remotes.length === 0) {
      teardownP2p("idle");
      return;
    }
    if (remotes.length > 1) {
      teardownP2p("multi", { notifyPeer: true });
      return;
    }

    const remote = remotes[0];
    if (
      !forceRetry &&
      state.p2p.peerId === remote.clientId &&
      (state.p2p.status === "probing" ||
        state.p2p.status === "p2p-lan" ||
        state.p2p.status === "p2p-ts" ||
        state.p2p.status === "p2p-ipv6" ||
        state.p2p.status === "p2p-wan" ||
        state.p2p.status === "relay")
    ) {
      updateConnectionUi();
      return;
    }

    teardownP2p("probing", {
      notifyPeer: Boolean(state.p2p.peerId && state.p2p.peerId !== remote.clientId),
      keepRetryCount: false,
      keepBgStep: silent,
      silentBg: silent,
    });
    state.p2p.peerId = remote.clientId;
    state.p2p.status = "probing";
    state.p2p.silentBg = Boolean(silent);
    updateConnectionUi();

    if (state.clientId && state.clientId < remote.clientId) {
      void startP2pOffer(remote.clientId, silent);
    } else {
      // Responder waits for initiator offer within timeout window
      const waitSid = randomId(6);
      state.p2p.sid = waitSid;
      scheduleP2pTimeout(waitSid, silent);
    }
  }

  function sendP2pJson(obj) {
    if (!isP2pOpen()) return false;
    try {
      state.p2p.dc.send(
        JSON.stringify({
          ...obj,
          from: state.clientId,
          fromDevice: state.deviceName,
          fromKind: state.deviceKind,
        })
      );
      return true;
    } catch {
      teardownP2p("relay", { preservePeerId: true });
      return false;
    }
  }

  function sendDataJsonPreferP2p(obj) {
    if (isP2pOpen() && sendP2pJson(obj)) {
      return "p2p";
    }
    if (sendJson(obj)) {
      return "relay";
    }
    return null;
  }

  function waitForDcBufferLow(dc) {
    return new Promise((resolve) => {
      if (!dc || dc.readyState !== "open" || dc.bufferedAmount <= P2P_MAX_BUFFERED) {
        resolve();
        return;
      }
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        dc.removeEventListener("bufferedamountlow", finish);
        dc.removeEventListener("close", finish);
        dc.removeEventListener("error", finish);
        resolve();
      };
      try {
        dc.bufferedAmountLowThreshold = Math.floor(P2P_MAX_BUFFERED / 2);
      } catch {
        // ignore
      }
      dc.addEventListener("bufferedamountlow", finish);
      dc.addEventListener("close", finish);
      dc.addEventListener("error", finish);
      const timer = setTimeout(finish, 150);
    });
  }

  async function waitForWsOpen(timeoutMs = 8000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (state.ws && state.ws.readyState === WebSocket.OPEN) {
        return true;
      }
      await new Promise((r) => setTimeout(r, 120));
    }
    throw new Error("连接已断开");
  }

  async function initRoom(forceNew = false, manualJoin = null) {
    clearPendingAutoCopy();
    state.incomingTransfers.clear();
    teardownP2p("idle", { notifyPeer: true });

    const url = new URL(window.location.href);
    let roomId = "";
    let isCreator = false;
    let explicitKey = null;
    let joinedExternal = false;

    if (manualJoin && manualJoin.roomId) {
      roomId = manualJoin.roomId;
      isCreator = false;
      explicitKey = manualJoin.keyBase64 || "";
      joinedExternal = true;
    } else if (forceNew) {
      roomId = randomId(8);
      isCreator = true;
      explicitKey = null;
    } else {
      const fromUrl = (url.searchParams.get("room") || "")
        .trim()
        .replace(/[^a-zA-Z0-9_-]/g, "")
        .toLowerCase()
        .slice(0, 48);
      if (fromUrl.length >= 4) {
        roomId = fromUrl;
        isCreator = false;
        joinedExternal = true;
      } else {
        roomId = randomId(8);
        isCreator = true;
      }
    }

    state.roomId = roomId;
    await initCryptoFromHashOrGenerate(isCreator, explicitKey);
    refreshRoomShareUrl();

    if (joinedExternal && state.deviceKind === "mobile") {
      document.body.classList.add("is-joined-mobile");
      document.body.classList.remove("show-mobile-qr");
    } else {
      document.body.classList.remove("is-joined-mobile", "show-mobile-qr");
    }

    connectWebSocket();
  }

  // -------------------------
  // WebSocket Transport
  // -------------------------

  function connectWebSocket() {
    clearTimeout(state.reconnectTimer);
    clearInterval(state.heartbeatTimer);

    if (state.ws) {
      try {
        state.ws.onclose = null;
        state.ws.close();
      } catch {
        // Ignore
      }
      state.ws = null;
    }

    const wsProto = window.location.protocol === "https:" ? "wss:" : "ws:";
    const basePath = window.location.pathname.endsWith("/")
      ? window.location.pathname
      : window.location.pathname.replace(/\/[^/]*$/, "/");
    const wsUrl = `${wsProto}//${window.location.host}${basePath}ws?room=${encodeURIComponent(
      state.roomId
    )}&device=${encodeURIComponent(state.deviceName)}&kind=${state.deviceKind}`;

    const ws = new WebSocket(wsUrl);
    ws.binaryType = "arraybuffer";
    state.ws = ws;

    ws.onopen = () => {
      state.wsConnected = true;
      state.reconnectAttempts = 0;
      updateConnectionUi();
      sendCryptoHello(null, false);

      state.heartbeatTimer = setInterval(() => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send("ping");
        }
      }, HEARTBEAT_MS);
    };

    ws.onmessage = (event) => {
      if (typeof event.data === "string") {
        if (event.data === "pong") return;
        void handleTextMessage(event.data, "relay");
      } else if (event.data instanceof ArrayBuffer) {
        void handleBinaryChunk(event.data, "relay");
      }
    };

    ws.onclose = () => {
      state.wsConnected = false;
      state.peers = [];
      clearInterval(state.heartbeatTimer);
      teardownP2p("idle");
      updateConnectionUi();

      const delay = Math.min(4000, 1000 * Math.pow(1.6, state.reconnectAttempts));
      state.reconnectAttempts += 1;
      state.reconnectTimer = setTimeout(() => {
        connectWebSocket();
      }, delay);
    };

    ws.onerror = () => {
      // onclose will handle reconnect
    };
  }

  function sendJson(obj) {
    if (!state.ws || state.ws.readyState !== WebSocket.OPEN) {
      return false;
    }
    state.ws.send(JSON.stringify(obj));
    return true;
  }

  // -------------------------
  // Incoming Message Handling
  // -------------------------

  async function handleTextMessage(raw, route = "relay") {
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    if (!msg || !msg.type) return;

    if (msg.type === "welcome") {
      state.clientId = msg.clientId || "";
      state.peers = Array.isArray(msg.peers) ? msg.peers : [];
      state.p2p.peerNoRtc = false;
      reconcileP2pPeer();
      return;
    }

    if (msg.type === "peers") {
      const prevCount = getRemotePeers().length;
      state.peers = Array.isArray(msg.peers) ? msg.peers : [];
      const nextCount = getRemotePeers().length;
      if (nextCount === 0) {
        state.p2p.peerNoRtc = false;
      }
      reconcileP2pPeer();
      if (prevCount === 0 && nextCount > 0) {
        const latest = getRemotePeers()[0];
        showToast(`${latest.device} 已加入，可以开始传文件了`);
      }
      return;
    }

    if (msg.type === "rtc-offer") {
      void handleRtcOffer(msg);
      return;
    }

    if (msg.type === "rtc-answer") {
      void handleRtcAnswer(msg);
      return;
    }

    if (msg.type === "rtc-ice") {
      void handleRtcIce(msg);
      return;
    }

    if (msg.type === "rtc-bye") {
      if (msg.sid && msg.sid === state.p2p.sid) {
        teardownP2p("relay", { preservePeerId: true });
      }
      return;
    }

    if (msg.type === "rtc-reprobe") {
      const remotes = getRemotePeers();
      if (
        remotes.length === 1 &&
        remotes[0].clientId === msg.from &&
        !isP2pOpen() &&
        state.clientId &&
        state.clientId < msg.from
      ) {
        const silent = Boolean(msg.silent);
        if (!silent) {
          state.p2p.bgStep = 0;
        }
        reconcileP2pPeer(true, { silent });
      }
      return;
    }

    if (msg.type === "crypto-hello") {
      const localFp = state.keyBase64 ? state.keyBase64.slice(0, 8) : "";
      const remoteE2ee = Boolean(msg.e2ee);
      const remoteFp = String(msg.keyFp || "");
      const mismatch =
        state.e2eeEnabled &&
        (!remoteE2ee || (remoteFp && localFp && remoteFp !== localFp));

      if (mismatch) {
        downgradeToCompatRelay("对方通过房间码加入，已自动切换为兼容直传模式");
      }
      if (msg.noRtc) {
        state.p2p.peerNoRtc = true;
        teardownP2p("relay");
        updateConnectionUi();
      }
      if (!msg.reply && msg.from) {
        sendCryptoHello(msg.from, true);
      }
      return;
    }

    if (msg.type === "text") {
      try {
        const plain = await decryptTextPayload(msg.payload);
        const remoteFallback = getRemotePeers()[0];
        const textUi = addTextFeedItem({
          direction: "in",
          fromDevice: msg.fromDevice || remoteFallback?.device || "对方设备",
          text: plain,
          route,
        });
        if (state.autoCopy) {
          void tryAutoCopy({
            kind: "text",
            label: "文字消息",
            btn: textUi.copyBtn,
            originalLabel: "复制文字",
            run: (fromGesture) => copyToClipboard(plain, { requireUserGesture: !fromGesture }),
            runBridge: () => copyTextViaLocalBridge(plain),
          });
        } else {
          showToast("收到一条新文字");
        }
      } catch (err) {
        showToast(`文字解密失败：${err.message}`);
      }
      return;
    }

    if (msg.type === "file-start") {
      const remoteFallback = getRemotePeers()[0];
      const senderId = msg.from || remoteFallback?.clientId || "";
      const existing = state.incomingTransfers.get(msg.transferId);
      if (existing) {
        if (route !== existing.initialRoute && existing.currentRoute !== "failover") {
          existing.currentRoute = "failover";
          setCardRoute(existing.ui, "failover");
        }
        sendDataJsonPreferP2p({
          type: "file-ack",
          to: senderId,
          transferId: msg.transferId,
          receivedIndex: -1,
          contiguousIndex: existing.nextMissing - 1,
        });
        return;
      }

      try {
        const metaStr = await decryptTextPayload(msg.meta);
        const meta = JSON.parse(metaStr);
        const ui = createFileFeedItem({
          transferId: msg.transferId,
          direction: "in",
          fromDevice: msg.fromDevice || remoteFallback?.device || "对方设备",
          name: meta.name || "未命名文件",
          size: Number(meta.size) || 0,
          mime: meta.mime || "application/octet-stream",
          route,
        });

        state.incomingTransfers.set(msg.transferId, {
          transferId: msg.transferId,
          from: senderId,
          name: meta.name || "未命名文件",
          size: Number(meta.size) || 0,
          mime: meta.mime || "application/octet-stream",
          totalChunks: Number(meta.totalChunks) || 0,
          chunks: new Array(Number(meta.totalChunks) || 0),
          receivedChunks: 0,
          receivedBytes: 0,
          nextMissing: 0,
          initialRoute: route,
          currentRoute: route,
          startedAt: Date.now(),
          ui,
        });

        // Acknowledge start so sender knows receiver is ready
        sendDataJsonPreferP2p({
          type: "file-ack",
          to: senderId,
          transferId: msg.transferId,
          receivedIndex: -1,
          contiguousIndex: -1,
        });
      } catch (err) {
        showToast(`无法接收文件：${err.message}`);
      }
      return;
    }

    if (msg.type === "file-ack") {
      const tracker = state.outgoingAckWaiters.get(msg.transferId);
      if (tracker) {
        const idx = Number(msg.receivedIndex);
        if (idx === -1) {
          tracker.startAcked = true;
        }
        if (idx > tracker.lastAck) {
          tracker.lastAck = idx;
        }
        const contig =
          typeof msg.contiguousIndex === "number" ? Number(msg.contiguousIndex) : idx;
        if (contig > tracker.lastContiguousAck) {
          tracker.lastContiguousAck = contig;
        }
        const waiters = tracker.waiters.splice(0, tracker.waiters.length);
        for (const resolve of waiters) resolve();
      }
      return;
    }

    if (msg.type === "file-end") {
      const transfer = state.incomingTransfers.get(msg.transferId);
      if (transfer && transfer.receivedChunks >= transfer.totalChunks) {
        finalizeIncomingTransfer(transfer);
      }
    }
  }

  async function handleBinaryChunk(arrayBuffer, route = "relay") {
    let frame;
    try {
      frame = unpackChunkFrame(arrayBuffer);
    } catch {
      return;
    }

    const transfer = state.incomingTransfers.get(frame.transferId);
    if (!transfer) return;

    if (route !== transfer.initialRoute && transfer.currentRoute !== "failover") {
      transfer.currentRoute = "failover";
      setCardRoute(transfer.ui, "failover");
    }

    try {
      const plainChunk = await decryptBytes(frame.iv, frame.payload);
      if (!transfer.chunks[frame.chunkIndex]) {
        transfer.chunks[frame.chunkIndex] = plainChunk;
        transfer.receivedChunks += 1;
        transfer.receivedBytes += plainChunk.byteLength;
      }

      while (
        transfer.nextMissing < transfer.totalChunks &&
        transfer.chunks[transfer.nextMissing]
      ) {
        transfer.nextMissing += 1;
      }
      const contiguousIndex = transfer.nextMissing - 1;

      updateTransferProgress(
        transfer.ui,
        transfer.receivedBytes,
        transfer.size,
        transfer.startedAt
      );

      const isComplete = transfer.receivedChunks >= transfer.totalChunks;
      const shouldAck =
        isComplete ||
        route !== "p2p" ||
        transfer.receivedChunks === 1 ||
        frame.chunkIndex % 4 === 0;

      if (shouldAck) {
        sendDataJsonPreferP2p({
          type: "file-ack",
          to: transfer.from,
          transferId: transfer.transferId,
          receivedIndex: frame.chunkIndex,
          contiguousIndex,
        });
      }

      if (isComplete) {
        finalizeIncomingTransfer(transfer);
      }
    } catch (err) {
      transfer.ui.statusEl.textContent = `接收失败：${err.message}`;
      state.incomingTransfers.delete(transfer.transferId);
    }
  }

  function finalizeIncomingTransfer(transfer) {
    state.incomingTransfers.delete(transfer.transferId);
    const blob = new Blob(transfer.chunks, { type: transfer.mime });
    transfer.chunks = [];

    const blobUrl = URL.createObjectURL(blob);
    state.objectUrls.push(blobUrl);

    const elapsedSec = Math.max(0.05, (Date.now() - transfer.startedAt) / 1000);
    const avgSpeed = transfer.size / elapsedSec;
    const { ui } = transfer;
    ui.progressFill.style.width = "100%";
    ui.progressTrack.style.display = "none";
    ui.statusEl.textContent = `${formatBytes(transfer.size)} · 接收完成 · ${formatBytes(avgSpeed)}/s`;

    if (transfer.mime.startsWith("image/")) {
      const wrap = document.createElement("div");
      wrap.className = "preview-img-wrap";
      const img = document.createElement("img");
      img.src = blobUrl;
      img.alt = transfer.name;
      img.loading = "lazy";
      wrap.appendChild(img);
      wrap.addEventListener("click", () => openLightbox(blobUrl, transfer.name));
      ui.card.insertBefore(wrap, ui.actionsEl);
    }

    const dlBtn = document.createElement("a");
    dlBtn.className = "btn primary sm";
    dlBtn.href = blobUrl;
    dlBtn.download = transfer.name;
    dlBtn.textContent = "保存文件";
    ui.actionsEl.innerHTML = "";
    ui.actionsEl.appendChild(dlBtn);

    const isImg = isImageFile(transfer.name, transfer.mime);
    const isTxtFile = !isImg && isTextCopyableFile(transfer.name, transfer.mime, transfer.size);

    if (isImg) {
      const copyBtn = document.createElement("button");
      copyBtn.type = "button";
      copyBtn.className = "btn sm";
      copyBtn.textContent = "复制图片";
      ui.actionsEl.appendChild(copyBtn);

      let preparedBlob = null;
      const shouldPrepPng = canCopyImageToClipboard() || state.deviceKind === "desktop";
      const preparePromise = shouldPrepPng
        ? prepareImagePngBlob(blob)
            .then((pngBlob) => {
              preparedBlob = pngBlob;
              return pngBlob;
            })
            .catch(() => null)
        : Promise.resolve(null);

      copyBtn.addEventListener("click", async () => {
        if (!canCopyImageToClipboard()) {
          if (state.deviceKind === "desktop") {
            try {
              const pngBlob = preparedBlob || (await preparePromise);
              if (pngBlob) {
                await copyImageViaLocalBridge(pngBlob);
                clearPendingAutoCopy();
                flashCopied(copyBtn, "复制图片");
                showToast("图片已通过本地助手复制到剪贴板");
                return;
              }
            } catch {
              // Fall through to honest HTTP message
            }
          }
          showToast("当前为 HTTP 网页，浏览器禁止写入图片剪贴板，请改用 HTTPS 地址或运行本地助手");
          return;
        }
        try {
          const payload =
            preparedBlob ||
            preparePromise.then((b) => {
              if (!b) throw new Error("图片转换失败");
              return b;
            });
          await copyImageToClipboard(payload);
          clearPendingAutoCopy();
          flashCopied(copyBtn, "复制图片");
          showToast("图片已复制到剪贴板");
        } catch {
          if (state.deviceKind === "desktop") {
            try {
              const pngBlob = preparedBlob || (await preparePromise);
              if (pngBlob) {
                await copyImageViaLocalBridge(pngBlob);
                clearPendingAutoCopy();
                flashCopied(copyBtn, "复制图片");
                showToast("图片已通过本地助手复制到剪贴板");
                return;
              }
            } catch {
              // ignore
            }
          }
          showToast("复制图片失败，请长按或右键图片复制");
        }
      });

      if (state.autoCopy) {
        if (!shouldPrepPng) {
          showToast(`已收到图片 ${transfer.name}（HTTP 网页无法自动复制图片，请改用 HTTPS 地址）`);
        } else {
          void preparePromise.then((pngBlob) => {
            if (pngBlob) {
              return tryAutoCopy({
                kind: "image",
                label: transfer.name,
                btn: copyBtn,
                originalLabel: "复制图片",
                run: () => copyImageToClipboard(pngBlob),
                runBridge: () => copyImageViaLocalBridge(pngBlob),
              });
            }
            showToast(`已收到：${transfer.name}`);
          });
        }
      } else {
        showToast(`已收到：${transfer.name}`);
      }
    } else if (isTxtFile) {
      const copyBtn = document.createElement("button");
      copyBtn.type = "button";
      copyBtn.className = "btn sm";
      copyBtn.textContent = "复制内容";
      ui.actionsEl.appendChild(copyBtn);

      let cachedText = null;
      const readPromise = blob
        .text()
        .then((t) => {
          cachedText = t;
          return t;
        })
        .catch(() => null);

      const runCopyTextFile = async (fromGesture = true) => {
        const txt = cachedText !== null ? cachedText : await readPromise;
        if (txt === null) throw new Error("无法读取文本内容");
        await copyToClipboard(txt, { requireUserGesture: !fromGesture });
      };

      copyBtn.addEventListener("click", async () => {
        try {
          await runCopyTextFile(true);
          clearPendingAutoCopy();
          flashCopied(copyBtn, "复制内容");
          showToast("文件内容已复制到剪贴板");
        } catch {
          showToast("复制失败，请点击保存文件");
        }
      });

      if (state.autoCopy) {
        void readPromise.then((txt) => {
          if (txt !== null) {
            return tryAutoCopy({
              kind: "text",
              label: transfer.name,
              btn: copyBtn,
              originalLabel: "复制内容",
              run: (fromGesture) => copyToClipboard(txt, { requireUserGesture: !fromGesture }),
              runBridge: () => copyTextViaLocalBridge(txt),
            });
          }
          showToast(`已收到：${transfer.name}`);
        });
      } else {
        showToast(`已收到：${transfer.name}`);
      }
    } else {
      const copyNameBtn = document.createElement("button");
      copyNameBtn.type = "button";
      copyNameBtn.className = "btn sm";
      copyNameBtn.textContent = "复制文件名";
      ui.actionsEl.appendChild(copyNameBtn);
      copyNameBtn.addEventListener("click", async () => {
        try {
          await copyToClipboard(transfer.name);
          flashCopied(copyNameBtn, "复制文件名");
          showToast("已复制文件名");
        } catch {
          showToast("复制失败");
        }
      });
      showToast(
        state.autoCopy
          ? `已收到：${transfer.name}（此类型文件不支持自动复制，请点保存）`
          : `已收到：${transfer.name}`
      );
    }

    if (state.autoDownload) {
      dlBtn.click();
    }
  }

  // -------------------------
  // Outgoing File & Text Sending
  // -------------------------

  function enqueueFiles(fileList) {
    if (!fileList || fileList.length === 0) return;

    if (!state.wsConnected) {
      showToast("当前尚未连接到服务器，请稍候重试");
      return;
    }
    if (getRemotePeers().length === 0) {
      showToast("对方设备还未上线，请先让对方打开页面或扫码");
      return;
    }

    for (const file of Array.from(fileList)) {
      // Give unnamed camera photos a friendly timestamped filename
      let fileName = file.name;
      if (!fileName || /^image\.(jpg|jpeg|png|heic)$/i.test(fileName)) {
        const ext = (fileName && fileName.split(".").pop()) || "jpg";
        const now = new Date();
        const pad = (n) => String(n).padStart(2, "0");
        const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(
          now.getDate()
        )}_${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
        fileName = `photo_${stamp}.${ext}`;
      }
      state.sendQueue.push({ file, fileName });
    }

    if (!state.sending) {
      void processSendQueue();
    }
  }

  async function processSendQueue() {
    state.sending = true;
    while (state.sendQueue.length > 0) {
      const next = state.sendQueue.shift();
      try {
        await sendSingleFile(next.file, next.fileName);
      } catch (err) {
        console.error("[ScanDrop] send failed:", err);
        showToast(`发送失败：${err.message || err}`);
      }
    }
    state.sending = false;
  }

  async function sendSingleFile(file, fileName) {
    const transferId = randomId(10);
    let viaP2P = isP2pOpen();
    let chunkSize = WS_CHUNK_SIZE;
    if (viaP2P) {
      const maxMsg = state.p2p.pc?.sctp?.maxMessageSize || 0;
      chunkSize = maxMsg > 0 && maxMsg < 40000 ? P2P_SMALL_CHUNK_SIZE : P2P_CHUNK_SIZE;
    }

    const totalChunks = Math.max(1, Math.ceil(file.size / chunkSize));
    const mime = file.type || "application/octet-stream";

    const ui = createFileFeedItem({
      transferId,
      direction: "out",
      fromDevice: state.deviceName,
      name: fileName,
      size: file.size,
      mime,
      route: viaP2P ? "p2p" : "relay",
    });

    if (mime.startsWith("image/")) {
      const localUrl = URL.createObjectURL(file);
      state.objectUrls.push(localUrl);
      const wrap = document.createElement("div");
      wrap.className = "preview-img-wrap";
      const img = document.createElement("img");
      img.src = localUrl;
      img.alt = fileName;
      wrap.appendChild(img);
      wrap.addEventListener("click", () => openLightbox(localUrl, fileName));
      ui.card.insertBefore(wrap, ui.actionsEl);
    }

    const tracker = {
      startAcked: false,
      lastAck: -1,
      lastContiguousAck: -1,
      waiters: [],
    };
    state.outgoingAckWaiters.set(transferId, tracker);

    try {
      const metaPayload = await encryptTextPayload(
        JSON.stringify({
          name: fileName,
          size: file.size,
          mime,
          totalChunks,
          chunkSize,
        })
      );

      let chunkIndex = 0;
      let maxReportedBytes = 0;

      const failoverToRelay = async () => {
        if (!viaP2P) return false;
        viaP2P = false;
        setCardRoute(ui, "failover");
        showToast("P2P 中断，已无感切至服务器中转续传");
        await waitForWsOpen(8000);
        if (!tracker.startAcked) {
          if (!sendJson({ type: "file-start", transferId, meta: metaPayload })) {
            throw new Error("连接已断开");
          }
        }
        chunkIndex = Math.max(0, tracker.lastContiguousAck + 1);
        return true;
      };

      const startSent = viaP2P
        ? sendP2pJson({ type: "file-start", transferId, meta: metaPayload })
        : sendJson({ type: "file-start", transferId, meta: metaPayload });

      if (!startSent) {
        if (viaP2P) {
          await failoverToRelay();
        } else {
          await waitForWsOpen(8000);
          if (!sendJson({ type: "file-start", transferId, meta: metaPayload })) {
            throw new Error("连接已断开");
          }
        }
      }

      const startedAt = Date.now();
      let wsStallCount = 0;
      let p2pStallCount = 0;

      while (tracker.lastContiguousAck < totalChunks - 1) {
        if (chunkIndex < totalChunks) {
          if (viaP2P && !isP2pOpen()) {
            await failoverToRelay();
            continue;
          }

          const ackWindow = viaP2P ? P2P_ACK_WINDOW : WS_ACK_WINDOW;
          if (chunkIndex - tracker.lastContiguousAck > ackWindow) {
            const prevContig = tracker.lastContiguousAck;
            await waitForAckOrTimeout(tracker, viaP2P ? 2000 : 3000);

            if (viaP2P && !isP2pOpen()) {
              await failoverToRelay();
              continue;
            }
            if (tracker.lastContiguousAck === prevContig) {
              if (viaP2P) {
                p2pStallCount += 1;
                if (p2pStallCount >= 2) {
                  teardownP2p("relay", { preservePeerId: true });
                  await failoverToRelay();
                  continue;
                }
              } else {
                wsStallCount += 1;
                if (wsStallCount >= 5) {
                  throw new Error("对方响应超时");
                }
              }
            } else {
              wsStallCount = 0;
              p2pStallCount = 0;
            }
            continue;
          }

          const start = chunkIndex * chunkSize;
          const end = Math.min(file.size, start + chunkSize);
          const sliceBuf = await file.slice(start, end).arrayBuffer();
          const plainBytes = new Uint8Array(sliceBuf);
          const { iv, data } = await encryptBytes(plainBytes);
          const frame = packChunkFrame(transferId, chunkIndex, iv, data);

          if (viaP2P) {
            if (!isP2pOpen()) {
              await failoverToRelay();
              continue;
            }
            if (state.p2p.dc.bufferedAmount > P2P_MAX_BUFFERED) {
              await waitForDcBufferLow(state.p2p.dc);
            }
            if (!isP2pOpen()) {
              await failoverToRelay();
              continue;
            }
            try {
              state.p2p.dc.send(frame);
            } catch {
              teardownP2p("relay", { preservePeerId: true });
              await failoverToRelay();
              continue;
            }
          } else {
            while (
              state.ws &&
              state.ws.readyState === WebSocket.OPEN &&
              state.ws.bufferedAmount > 4 * 1024 * 1024
            ) {
              await new Promise((r) => setTimeout(r, 40));
            }
            if (!state.ws || state.ws.readyState !== WebSocket.OPEN) {
              await waitForWsOpen(8000);
            }
            state.ws.send(frame);
          }

          maxReportedBytes = Math.max(maxReportedBytes, end);
          updateTransferProgress(ui, maxReportedBytes, file.size, startedAt);
          chunkIndex += 1;
          wsStallCount = 0;
          p2pStallCount = 0;
        } else {
          // All chunks sent; confirm final tail chunks arrived (failover if P2P dropped right at the end)
          const prevContig = tracker.lastContiguousAck;
          await waitForAckOrTimeout(tracker, viaP2P ? 2000 : 3000);
          if (tracker.lastContiguousAck >= totalChunks - 1) break;
          if (viaP2P && !isP2pOpen()) {
            await failoverToRelay();
            continue;
          }
          if (tracker.lastContiguousAck === prevContig) {
            if (viaP2P) {
              p2pStallCount += 1;
              if (p2pStallCount >= 2) {
                teardownP2p("relay", { preservePeerId: true });
                await failoverToRelay();
                continue;
              }
            } else {
              wsStallCount += 1;
              if (wsStallCount >= 4) {
                break;
              }
            }
          }
        }
      }

      sendDataJsonPreferP2p({ type: "file-end", transferId });
      const elapsedSec = Math.max(0.05, (Date.now() - startedAt) / 1000);
      const avgSpeed = file.size / elapsedSec;
      ui.progressFill.style.width = "100%";
      ui.progressTrack.style.display = "none";
      ui.statusEl.textContent = `${formatBytes(file.size)} · 已发送 · ${formatBytes(avgSpeed)}/s`;

      if (isImageFile(fileName, mime)) {
        const copyOutBtn = document.createElement("button");
        copyOutBtn.type = "button";
        copyOutBtn.className = "btn sm";
        copyOutBtn.textContent = "复制图片";
        let outPreparedBlob = null;
        const outPrepPromise = canCopyImageToClipboard()
          ? prepareImagePngBlob(file)
              .then((pngBlob) => {
                outPreparedBlob = pngBlob;
                return pngBlob;
              })
              .catch(() => null)
          : Promise.resolve(null);
        copyOutBtn.addEventListener("click", async () => {
          if (!canCopyImageToClipboard()) {
            showToast("当前为 HTTP 网页，浏览器禁止写入图片剪贴板，请改用 HTTPS 地址或右键图片复制");
            return;
          }
          try {
            const payload =
              outPreparedBlob ||
              outPrepPromise.then((b) => {
                if (!b) throw new Error("图片转换失败");
                return b;
              });
            await copyImageToClipboard(payload);
            flashCopied(copyOutBtn, "复制图片");
            showToast("图片已复制到剪贴板");
          } catch {
            showToast("复制图片失败");
          }
        });
        ui.actionsEl.appendChild(copyOutBtn);
      } else if (isTextCopyableFile(fileName, mime, file.size)) {
        const copyOutBtn = document.createElement("button");
        copyOutBtn.type = "button";
        copyOutBtn.className = "btn sm";
        copyOutBtn.textContent = "复制内容";
        let outText = null;
        const outReadPromise = file
          .text()
          .then((t) => {
            outText = t;
            return t;
          })
          .catch(() => null);
        copyOutBtn.addEventListener("click", async () => {
          try {
            const t = outText !== null ? outText : await outReadPromise;
            if (t === null) throw new Error("read failed");
            await copyToClipboard(t);
            flashCopied(copyOutBtn, "复制内容");
            showToast("文件内容已复制到剪贴板");
          } catch {
            showToast("复制失败");
          }
        });
        ui.actionsEl.appendChild(copyOutBtn);
      }
    } catch (err) {
      ui.statusEl.textContent = `发送失败：${err.message || err}`;
      throw err;
    } finally {
      state.outgoingAckWaiters.delete(transferId);
    }
  }

  function waitForAckOrTimeout(tracker, timeoutMs) {
    return new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(finish, timeoutMs);
      tracker.waiters.push(finish);
    });
  }

  async function sendTextMessage() {
    const text = dom.textInput.value.trim();
    if (!text) return;
    if (!state.wsConnected) {
      showToast("尚未连接到服务器");
      return;
    }
    if (getRemotePeers().length === 0) {
      showToast("对方设备还未上线，请先让对方扫码连接");
      return;
    }

    const payload = await encryptTextPayload(text);
    const usedRoute = sendDataJsonPreferP2p({ type: "text", payload });
    if (usedRoute) {
      dom.textInput.value = "";
      addTextFeedItem({
        direction: "out",
        fromDevice: state.deviceName,
        text,
        route: usedRoute,
      });
    }
  }

  // -------------------------
  // Feed UI Builders
  // -------------------------

  function hideEmptyState() {
    if (dom.emptyState) {
      dom.emptyState.style.display = "none";
    }
  }

  function routeTagLabel(route) {
    if (route === "p2p") return "P2P 直连";
    if (route === "failover") return "P2P→中转";
    return "服务器中转";
  }

  function setCardRoute(ui, route) {
    if (!ui || !ui.routeTagEl) return;
    ui.routeTagEl.className = `route-tag ${route}`;
    ui.routeTagEl.textContent = routeTagLabel(route);
  }

  function createFileFeedItem({ direction, fromDevice, name, size, route = "relay" }) {
    hideEmptyState();
    const card = document.createElement("article");
    card.className = "feed-item";

    const dirLabel = direction === "in" ? `来自 ${fromDevice}` : "已发出";
    card.innerHTML = `
      <div class="feed-item-top">
        <div class="item-meta">
          <div class="item-name">${escapeHtml(name)}</div>
          <div class="item-sub">
            <span class="dir-tag ${direction}">${escapeHtml(dirLabel)}</span>
            <span class="route-tag ${route} js-route-tag">${routeTagLabel(route)}</span>
            <span class="js-status">${formatBytes(size)} · 传输中...</span>
          </div>
        </div>
      </div>
      <div class="progress-track js-track">
        <div class="progress-fill js-fill"></div>
      </div>
      <div class="item-actions js-actions"></div>
    `;

    dom.feedList.prepend(card);
    return {
      card,
      routeTagEl: card.querySelector(".js-route-tag"),
      statusEl: card.querySelector(".js-status"),
      progressTrack: card.querySelector(".js-track"),
      progressFill: card.querySelector(".js-fill"),
      actionsEl: card.querySelector(".js-actions"),
    };
  }

  function updateTransferProgress(ui, currentBytes, totalBytes, startedAt) {
    const pct = totalBytes > 0 ? Math.min(100, (currentBytes / totalBytes) * 100) : 100;
    const elapsedSec = Math.max(0.1, (Date.now() - startedAt) / 1000);
    const speed = currentBytes / elapsedSec;
    ui.progressFill.style.width = `${pct.toFixed(1)}%`;
    ui.statusEl.textContent = `${formatBytes(currentBytes)} / ${formatBytes(
      totalBytes
    )} · ${pct.toFixed(0)}% · ${formatBytes(speed)}/s`;
  }

  function addTextFeedItem({ direction, fromDevice, text, route = "relay" }) {
    hideEmptyState();
    const card = document.createElement("article");
    card.className = "feed-item";
    const dirLabel = direction === "in" ? `来自 ${fromDevice}` : "已发出";

    card.innerHTML = `
      <div class="feed-item-top">
        <div class="item-meta">
          <div class="item-sub">
            <span class="dir-tag ${direction}">${escapeHtml(dirLabel)}</span>
            <span class="route-tag ${route}">${routeTagLabel(route)}</span>
            <span>文字消息</span>
          </div>
        </div>
      </div>
      <div class="text-bubble"></div>
      <div class="item-actions">
        <button type="button" class="btn sm js-copy-text">复制文字</button>
      </div>
    `;

    card.querySelector(".text-bubble").textContent = text;
    const copyBtn = card.querySelector(".js-copy-text");
    copyBtn.addEventListener("click", async () => {
      try {
        await copyToClipboard(text);
        clearPendingAutoCopy();
        flashCopied(copyBtn, "复制文字");
        showToast("已复制到剪贴板");
      } catch {
        showToast("复制失败，请长按手动选择");
      }
    });

    dom.feedList.prepend(card);
    return { card, copyBtn };
  }

  function openLightbox(src, alt) {
    dom.lightboxImg.src = src;
    dom.lightboxImg.alt = alt || "图片预览";
    dom.lightbox.classList.add("show");
  }

  function closeLightbox() {
    dom.lightbox.classList.remove("show");
    dom.lightboxImg.src = "";
  }

  // -------------------------
  // Event Wiring
  // -------------------------

  function bindEvents() {
    if (dom.chkAutoCopy) {
      dom.chkAutoCopy.checked = state.autoCopy;
      updateBridgeUi();
      if (state.autoCopy && state.deviceKind === "desktop") {
        void probeLocalBridge(false);
      }
      dom.chkAutoCopy.addEventListener("change", () => {
        state.autoCopy = dom.chkAutoCopy.checked;
        localStorage.setItem(STORAGE_AUTO_COPY, String(state.autoCopy));
        updateBridgeUi();
        if (!state.autoCopy) {
          clearPendingAutoCopy();
          showToast("已关闭收到自动复制");
        } else {
          if (state.deviceKind === "desktop") {
            void probeLocalBridge(false);
          }
          if (window.isSecureContext) {
            showToast("已开启收到自动复制（支持文字、图片、文本文件）");
          } else {
            showToast("已开启收到自动复制（纯 HTTP 仅文字可用；运行本地助手或用 HTTPS 可复制图片）");
          }
        }
      });
    }

    if (dom.btnCheckBridge) {
      dom.btnCheckBridge.addEventListener("click", () => {
        void probeLocalBridge(true);
      });
    }

    if (dom.pendingCopyBanner) {
      dom.pendingCopyBanner.addEventListener("click", () => {
        void flushPendingAutoCopy({ silentFail: false, fromGesture: true });
      });
    }

    if (dom.routeNote) {
      dom.routeNote.addEventListener("click", () => {
        const canManualRetry =
          state.p2p.status === "relay" ||
          (state.p2p.status === "probing" && state.p2p.silentBg);
        if (canManualRetry) {
          requestP2pReprobe({ manual: true, silent: false, resetBackoff: true });
        }
      });
    }

    window.addEventListener("online", () => {
      if (state.wsConnected && state.p2p.status === "relay" && getRemotePeers().length === 1) {
        requestP2pReprobe({ manual: false, silent: true, resetBackoff: true });
      }
    });

    const netConn = navigator.connection || navigator.mozConnection || navigator.webkitConnection;
    if (netConn && typeof netConn.addEventListener === "function") {
      netConn.addEventListener("change", () => {
        if (state.wsConnected && state.p2p.status === "relay" && getRemotePeers().length === 1) {
          setTimeout(() => {
            if (state.wsConnected && state.p2p.status === "relay" && getRemotePeers().length === 1) {
              requestP2pReprobe({ manual: false, silent: true, resetBackoff: true });
            }
          }, 800);
        }
      });
    }

    window.addEventListener("focus", () => {
      if (window.isSecureContext && state.pendingAutoCopy && document.hasFocus()) {
        void flushPendingAutoCopy({ silentFail: true, fromGesture: false });
      }
    });

    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") {
        if (window.isSecureContext && state.pendingAutoCopy && document.hasFocus()) {
          void flushPendingAutoCopy({ silentFail: true, fromGesture: false });
        }
        // Returning to foreground: silently attempt P2P upgrade and resume backoff schedule if needed
        if (state.wsConnected && state.p2p.status === "relay" && getRemotePeers().length === 1) {
          requestP2pReprobe({ manual: false, silent: true, resetBackoff: false });
          if (state.p2p.status === "relay" && !state.p2p.bgTimer) {
            scheduleBackgroundP2pProbe();
          }
        }
      }
    });

    window.addEventListener("click", (e) => {
      if (!state.pendingAutoCopy) return;
      const target = e.target;
      if (
        target &&
        target.closest &&
        target.closest(
          "#pending-copy-banner, #bridge-bar, #chk-auto-copy, #route-note, #btn-copy-code, #room-code-text, #btn-copy-link, #btn-join-room, .js-copy-text, .item-actions button, textarea, input, a"
        )
      ) {
        return;
      }
      void flushPendingAutoCopy({ silentFail: false, fromGesture: true });
    });

    dom.chkAutoDownload.checked = state.autoDownload;
    dom.chkAutoDownload.addEventListener("change", () => {
      state.autoDownload = dom.chkAutoDownload.checked;
      localStorage.setItem(STORAGE_AUTO_DL, String(state.autoDownload));
    });

    dom.btnCopyLink.addEventListener("click", async () => {
      try {
        await copyToClipboard(state.shareUrl);
        clearPendingAutoCopy();
        showToast("已复制配对链接");
      } catch {
        showToast("复制失败，请手动复制地址栏");
      }
    });

    const handleCopyRoomCode = async () => {
      if (!state.roomId) return;
      try {
        await copyToClipboard(state.roomId);
        clearPendingAutoCopy();
        if (dom.btnCopyCode) flashCopied(dom.btnCopyCode, "复制码");
        showToast(`已复制房间码：${state.roomId}`);
      } catch {
        showToast("复制失败，请手动选中房间号");
      }
    };

    if (dom.btnCopyCode) {
      dom.btnCopyCode.addEventListener("click", () => {
        void handleCopyRoomCode();
      });
    }
    if (dom.roomCodeText) {
      dom.roomCodeText.addEventListener("click", () => {
        void handleCopyRoomCode();
      });
    }

    if (dom.joinRoomForm && dom.joinRoomInput) {
      dom.joinRoomForm.addEventListener("submit", async (e) => {
        e.preventDefault();
        const parsed = parseRoomInput(dom.joinRoomInput.value);
        if (parsed.error) {
          showToast(parsed.error);
          dom.joinRoomInput.focus();
          return;
        }
        if (
          parsed.roomId === state.roomId &&
          (!parsed.keyBase64 || parsed.keyBase64 === state.keyBase64)
        ) {
          showToast(`你已经在房间 ${parsed.roomId} 中`);
          dom.joinRoomInput.value = "";
          return;
        }
        dom.joinRoomInput.value = "";
        dom.joinRoomInput.blur();
        await initRoom(false, {
          roomId: parsed.roomId,
          keyBase64: parsed.keyBase64,
        });
        showToast(`已加入房间：${parsed.roomId}`);
      });
    }

    dom.btnNewRoom.addEventListener("click", () => {
      void initRoom(true);
      showToast("已切换新房间");
    });

    dom.btnToggleQr.addEventListener("click", () => {
      document.body.classList.toggle("show-mobile-qr");
    });

    dom.btnCamera.addEventListener("click", () => {
      dom.inputCamera.value = "";
      dom.inputCamera.click();
    });

    dom.inputCamera.addEventListener("change", (e) => {
      if (e.target.files && e.target.files.length > 0) {
        enqueueFiles(e.target.files);
      }
    });

    dom.btnPickFiles.addEventListener("click", () => {
      dom.inputFiles.value = "";
      dom.inputFiles.click();
    });

    dom.inputFiles.addEventListener("change", (e) => {
      if (e.target.files && e.target.files.length > 0) {
        enqueueFiles(e.target.files);
      }
    });

    dom.dropzone.addEventListener("click", () => {
      dom.inputFiles.value = "";
      dom.inputFiles.click();
    });

    dom.dropzone.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        dom.inputFiles.click();
      }
    });

    dom.btnSendText.addEventListener("click", () => {
      void sendTextMessage();
    });

    dom.textInput.addEventListener("keydown", (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
        e.preventDefault();
        void sendTextMessage();
      }
    });

    dom.btnClearFeed.addEventListener("click", () => {
      clearPendingAutoCopy();
      for (const u of state.objectUrls) URL.revokeObjectURL(u);
      state.objectUrls = [];
      dom.feedList.innerHTML = "";
      dom.feedList.appendChild(dom.emptyState);
      dom.emptyState.style.display = "block";
    });

    dom.lightbox.addEventListener("click", closeLightbox);
    window.addEventListener("keydown", (e) => {
      if (e.key === "Escape") closeLightbox();
    });

    // Global drag-and-drop on desktop
    let dragDepth = 0;
    window.addEventListener("dragenter", (e) => {
      e.preventDefault();
      if (e.dataTransfer && e.dataTransfer.types && e.dataTransfer.types.includes("Files")) {
        dragDepth += 1;
        dom.dropOverlay.classList.add("show");
      }
    });

    window.addEventListener("dragover", (e) => {
      e.preventDefault();
    });

    window.addEventListener("dragleave", (e) => {
      e.preventDefault();
      dragDepth = Math.max(0, dragDepth - 1);
      if (dragDepth === 0) {
        dom.dropOverlay.classList.remove("show");
      }
    });

    window.addEventListener("drop", (e) => {
      e.preventDefault();
      dragDepth = 0;
      dom.dropOverlay.classList.remove("show");
      if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length > 0) {
        enqueueFiles(e.dataTransfer.files);
      }
    });

    // Paste screenshots directly from clipboard
    window.addEventListener("paste", (e) => {
      const items = e.clipboardData && e.clipboardData.items;
      if (!items) return;
      const pastedFiles = [];
      for (const item of items) {
        if (item.kind === "file") {
          const f = item.getAsFile();
          if (f) pastedFiles.push(f);
        }
      }
      if (pastedFiles.length > 0) {
        e.preventDefault();
        enqueueFiles(pastedFiles);
      }
    });
  }

  bindEvents();
  void initRoom(false);
})();
