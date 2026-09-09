"use strict";
/**
 * 本地 Bridge HTTP 服务.
 *
 * 网页端用户脚本通过 POST 上报 source/state/lines/timeSync, 通过 SSE (/events) 接收命令.
 * 这里只做「管道 + 源存活登记」, 状态归并与活跃源选择在 bridge-client.js.
 *
 * 存活判定:
 *   - SSE 在线的源永不按 TTL 过期, 连接断开是即时且可靠的信号;
 *   - 只靠 POST 维持的源, TTL 放宽到 90s —— Chrome 对隐藏 ≥5 分钟的标签页把定时器
 *     限到每分钟一次, 20s 的 TTL 会让暂停中的后台标签页每分钟「消失-重现」一轮.
 *   - 每个页面实例带一个 epoch, 刷新页面时旧实例迟到的 closed 不会误删新实例.
 */

const http = require("http");
const { EventEmitter } = require("events");

const HOST = "127.0.0.1";
const DEFAULT_PORT = 18765;
const CONFIG_FILE = "bridge.json";
const PROTOCOL_VERSION = 2;
const SOURCE_TTL_MS = 90000;
/** 曾经有过 SSE 的源, 连接断开后多久没消息算消失. 正常重连只要 1.5s, 关掉的标签页不该赖到 90s */
const STREAM_CLOSED_GRACE_MS = 30000;
const EXPIRE_CHECK_MS = 5000;
const PING_INTERVAL_MS = 10000;
const MAX_BODY_BYTES = 2 * 1024 * 1024;
const SOURCE_ID_RE = /^[0-9a-f-]{16,}$/i;

function json(res, status, value, origin) {
  const body = JSON.stringify(value);
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Access-Control-Allow-Origin", origin || "null");
  res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.end(body);
}

function isValidPort(value) {
  return Number.isInteger(value) && value >= 0 && value < 65536;
}

class BridgeServer extends EventEmitter {
  /**
   * @param {object} [options] 测试用: pingIntervalMs / sourceTtlMs / streamClosedGraceMs
   */
  constructor(options) {
    super();
    const opts = options || {};
    this.pingIntervalMs = opts.pingIntervalMs || PING_INTERVAL_MS;
    this.sourceTtlMs = opts.sourceTtlMs || SOURCE_TTL_MS;
    this.streamClosedGraceMs = opts.streamClosedGraceMs || STREAM_CLOSED_GRACE_MS;
    this.server = null;
    this.port = null;
    this.config = null;
    this.secret = "";
    this.sources = new Map();
    this.timer = null;
  }

  info() {
    return { host: HOST, port: this.port, secret: this.secret, version: 1, protocol: PROTOCOL_VERSION };
  }

  /**
   * @param {object} [overrides] 覆盖持久化配置（测试用 port: 0 让系统分配端口）
   */
  start(overrides) {
    if (this.server) return Promise.resolve(this.info());
    this.loadConfig();
    if (overrides) Object.assign(this.config, overrides);
    this.secret = this.config.secret;
    this.server = http.createServer((req, res) => this.handle(req, res));
    return new Promise((resolve, reject) => {
      const onError = (err) => {
        this.server = null;
        this.port = null;
        reject(err);
      };
      this.server.once("error", onError);
      this.server.listen(this.config.port, HOST, () => {
        this.server.removeListener("error", onError);
        this.port = this.server.address().port;
        this.saveConfig();
        this.timer = setInterval(() => this.expireSources(), EXPIRE_CHECK_MS);
        if (this.timer.unref) this.timer.unref();
        this.emit("started", this.info());
        resolve(this.info());
      });
    });
  }

  configPath() {
    try {
      const { app } = require("electron");
      return require("path").join(app.getPath("userData"), CONFIG_FILE);
    } catch (_err) {
      return null;
    }
  }

  loadConfig() {
    let stored = {};
    const file = this.configPath();
    if (file) {
      try { stored = JSON.parse(require("fs").readFileSync(file, "utf8")); } catch (_err) { stored = {}; }
    }
    const envPort = Number.parseInt(process.env.DESKTOP_LYRICS_PORT, 10);
    const envSecret = process.env.DESKTOP_LYRICS_SECRET;
    this.config = {
      port: isValidPort(envPort) && envPort > 0 ? envPort : (Number(stored.port) || DEFAULT_PORT),
      secret: typeof envSecret === "string" ? envSecret : (typeof stored.secret === "string" ? stored.secret : ""),
    };
    this.secret = this.config.secret;
  }

  saveConfig() {
    const file = this.configPath();
    if (!file) return;
    try {
      const fs = require("fs");
      fs.mkdirSync(require("path").dirname(file), { recursive: true });
      // 重启重配置时 server 会先停止并清空 this.port, 此时要保存待启动配置中的端口。
      const port = this.port || (this.config && this.config.port) || DEFAULT_PORT;
      fs.writeFileSync(file, JSON.stringify({ host: HOST, port, secret: this.secret, version: 1 }, null, 2), "utf8");
    } catch (err) {
      this.emit("warning", `写入 Bridge 配置失败: ${err.message}`);
    }
  }

  currentConfig() {
    return {
      host: HOST,
      port: this.port || (this.config && this.config.port) || DEFAULT_PORT,
      secret: this.secret,
      version: 1,
      protocol: PROTOCOL_VERSION,
    };
  }

  async reconfigure(port, secret) {
    const nextPort = Number.parseInt(port, 10);
    if (!Number.isInteger(nextPort) || nextPort < 1 || nextPort > 65535) throw new Error("端口必须是 1-65535 之间的整数");
    if (typeof secret !== "string") throw new Error("Secret 必须是字符串");
    const wasRunning = Boolean(this.server);
    if (wasRunning) await this.stop();
    this.config = { port: nextPort, secret };
    this.secret = secret;
    if (!wasRunning) {
      this.saveConfig();
      return this.currentConfig();
    }
    this.saveConfig();
    await this.start();
    return this.currentConfig();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    for (const source of this.sources.values()) this.closeStream(source);
    this.sources.clear();
    if (!this.server) return Promise.resolve();
    const server = this.server;
    this.server = null;
    this.port = null;
    return new Promise((resolve) => server.close(() => resolve()));
  }

  authorized(req) {
    const header = String(req.headers.authorization || "");
    if (this.secret === "") return true;
    const querySecret = new URL(req.url, `http://${HOST}`).searchParams.get("secret");
    const supplied = header.startsWith("Bearer ") ? header.slice(7) : req.headers["x-bridge-secret"] || querySecret;
    return typeof supplied === "string" && supplied === this.secret;
  }

  validOrigin(req) {
    const origin = req.headers.origin;
    return !origin || origin === "null" || /^https?:\/\//i.test(origin);
  }

  readBody(req) {
    return new Promise((resolve, reject) => {
      let raw = "";
      req.setEncoding("utf8");
      req.on("data", (chunk) => {
        raw += chunk;
        if (raw.length > MAX_BODY_BYTES) {
          reject(new Error("请求体过大"));
          req.destroy();
        }
      });
      req.on("end", () => {
        try {
          resolve(raw ? JSON.parse(raw) : {});
        } catch (_err) {
          reject(new Error("JSON 格式无效"));
        }
      });
      req.on("error", reject);
    });
  }

  async handle(req, res) {
    const origin = req.headers.origin || "null";
    if (req.method === "OPTIONS") return json(res, 204, {}, origin);
    if (!this.validOrigin(req)) return json(res, 403, { ok: false, error: "来源不被允许" }, origin);
    const url = new URL(req.url, `http://${HOST}`);
    if (req.method === "GET" && url.pathname === "/info") {
      return json(res, 200, { ok: true, bridge: this.info() }, origin);
    }
    if (!this.authorized(req)) return json(res, 401, { ok: false, error: "Bridge secret 无效" }, origin);
    if (req.method === "GET" && url.pathname === "/events") return this.openEvents(req, res, url);
    if (req.method !== "POST") return json(res, 404, { ok: false, error: "路径不存在" }, origin);
    try {
      const body = await this.readBody(req);
      if (url.pathname === "/source") this.registerSource(body, origin);
      else if (url.pathname === "/state" || url.pathname === "/lines" || url.pathname === "/timeSync") {
        this.touchSource(body);
        this.emit(url.pathname.slice(1), body);
      } else if (url.pathname === "/command-result") this.emit("command-result", body);
      else return json(res, 404, { ok: false, error: "路径不存在" }, origin);
      return json(res, 200, { ok: true }, origin);
    } catch (err) {
      return json(res, 400, { ok: false, error: err.message }, origin);
    }
  }

  // ------------------------------------------------------------------ SSE

  openEvents(req, res, url) {
    const origin = req.headers.origin || "null";
    const sourceId = url.searchParams.get("sourceId");
    if (!sourceId || !SOURCE_ID_RE.test(sourceId)) return json(res, 400, { ok: false, error: "sourceId 无效" }, origin);
    const source = this.sources.get(sourceId) || { sourceId };
    this.adoptEpoch(source, { epoch: url.searchParams.get("epoch") });
    this.closeStream(source);
    source.res = res;
    source.hadStream = true;
    source.lastSeen = Date.now();
    this.sources.set(sourceId, source);

    res.statusCode = 200;
    res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
    res.setHeader("Cache-Control", "no-cache, no-store");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.write(": connected\n\n");

    // 保活: 注释行不会触发 EventSource 事件, 所以发一个真正的 ping 事件让网页端能做看门狗
    const ping = setInterval(() => {
      if (source.res !== res || !this.writeEvent(source, "ping", { at: Date.now() })) clearInterval(ping);
    }, this.pingIntervalMs);
    if (ping.unref) ping.unref();

    req.on("close", () => {
      clearInterval(ping);
      if (source.res === res) source.res = null;
      source.lastSeen = Date.now();
      this.emit("streamClosed", { sourceId });
    });
    this.emit("streamOpened", { sourceId });
  }

  writeEvent(source, event, data) {
    if (!source || !source.res) return false;
    try {
      source.res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      return true;
    } catch (_err) {
      source.res = null;
      return false;
    }
  }

  closeStream(source) {
    if (!source || !source.res) return;
    const res = source.res;
    source.res = null;
    try { res.end(); } catch (_err) { /* 连接已经没了 */ }
  }

  send(sourceId, event, data) {
    const source = this.sources.get(sourceId);
    if (!source || !source.res) throw new Error("网页端未连接");
    if (!this.writeEvent(source, event, data)) throw new Error("网页端连接已断开");
  }

  // ------------------------------------------------------------------ 源登记

  /** 同一 sourceId 换了 epoch = 页面刷新了, 记下来以便识别旧实例迟到的消息 */
  adoptEpoch(source, data) {
    const epoch = data && typeof data.epoch === "string" ? data.epoch : "";
    if (epoch && source.epoch !== epoch) source.epoch = epoch;
  }

  registerSource(data, origin) {
    if (!data || typeof data.sourceId !== "string" || !SOURCE_ID_RE.test(data.sourceId)) throw new Error("sourceId 无效");
    const existing = this.sources.get(data.sourceId);
    if (data.closed) {
      if (!existing) return;
      if (existing.epoch && data.epoch && existing.epoch !== data.epoch) {
        this.emit("staleClosed", { sourceId: data.sourceId, epoch: data.epoch });
        return;
      }
      this.dropSource(data.sourceId, "closed");
      return;
    }
    const source = existing || { sourceId: data.sourceId };
    this.adoptEpoch(source, data);
    Object.assign(source, { title: data.title || "", workTitle: data.workTitle || "", lastSeen: Date.now(), origin });
    this.sources.set(data.sourceId, source);
    this.emit("source", Object.assign({}, data, { title: source.title, workTitle: source.workTitle }));
  }

  touchSource(data) {
    if (!data || typeof data.sourceId !== "string") throw new Error("sourceId 无效");
    const source = this.sources.get(data.sourceId) || { sourceId: data.sourceId };
    this.adoptEpoch(source, data);
    source.lastSeen = Date.now();
    this.sources.set(data.sourceId, source);
  }

  dropSource(sourceId, reason) {
    const source = this.sources.get(sourceId);
    if (!source) return;
    this.closeStream(source);
    this.sources.delete(sourceId);
    this.emit("sourceGone", { sourceId, reason });
  }

  expireSources() {
    const now = Date.now();
    for (const [sourceId, source] of this.sources) {
      if (source.res) continue;
      const ttl = source.hadStream ? this.streamClosedGraceMs : this.sourceTtlMs;
      if (now - (source.lastSeen || 0) > ttl) this.dropSource(sourceId, "timeout");
    }
  }

  /** 诊断用: 各源的连接情况 */
  describeSources() {
    const now = Date.now();
    return Array.from(this.sources.values()).map((source) => ({
      sourceId: source.sourceId,
      epoch: source.epoch || "",
      sse: Boolean(source.res),
      hadStream: Boolean(source.hadStream),
      lastSeenAgoMs: now - (source.lastSeen || 0),
    }));
  }
}

module.exports = new BridgeServer();
module.exports.BridgeServer = BridgeServer;
module.exports.PROTOCOL_VERSION = PROTOCOL_VERSION;
