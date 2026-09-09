"use strict";
/**
 * Bridge 客户端: 把服务端收到的各路网页端消息归并成「每路一个槽位」, 并选出活跃源.
 *
 * 鲁棒性要点:
 *   - 网页端的 POST 是并发的, 可能乱序到达. 每条消息带 epoch(页面实例) + seq(递增号),
 *     旧序号一律丢弃, 否则「暂停」之后迟到的 timeSync 会把 playing 改回 true 且永不纠正.
 *   - 先重算活跃源再转发, 使某路变活跃的那条消息本身不会被丢掉.
 *   - 源消失后保留 tombstone 5 分钟: 同一 sourceId 回来时立即恢复歌词与状态,
 *     并自动向它要一次快照, 不必等歌词「变化」才重发.
 */

const { EventEmitter } = require("events");
const { selectActive, isPlaying, PLAYING_STALE_MS } = require("./active-source");

const COMMAND_TIMEOUT_MS = 8000;
const TOMBSTONE_TTL_MS = 5 * 60 * 1000;
const TOMBSTONE_GC_MS = 60 * 1000;
const SNAPSHOT_REQUEST_DELAY_MS = 1000;
const DEBUG = Boolean(process.env.DESKTOP_LYRICS_DEBUG);

function debug(...args) {
  if (DEBUG) console.log("[bridge]", ...args);
}

function emptySource(sourceId) {
  return {
    sourceId,
    state: null,
    lines: [],
    linesRev: -1,
    linesHash: "",
    timeSync: null,
    title: "",
    workTitle: "",
    hidden: false,
    epoch: "",
    previousEpoch: "",
    lastSeq: -1,
    lastStateAt: 0,
    lastLinesAt: 0,
    lastSeenAt: 0,
    playingSince: 0,
    lastPlayingAt: 0,
    alive: true,
    goneAt: 0,
    dropped: 0,
  };
}

class BridgeClient extends EventEmitter {
  /**
   * @param {object} [server] 默认用单例 bridge-server; 测试时注入假服务端
   * @param {object} [options] snapshotRequestDelayMs / tombstoneTtlMs
   */
  constructor(server, options) {
    super();
    const opts = options || {};
    this.server = server || require("./bridge-server");
    this.snapshotRequestDelayMs = opts.snapshotRequestDelayMs || SNAPSHOT_REQUEST_DELAY_MS;
    this.tombstoneTtlMs = opts.tombstoneTtlMs || TOMBSTONE_TTL_MS;
    this.connected = false;
    this.info = null;
    this.sources = new Map();
    this.tombstones = new Map();
    this.activeSourceId = null;
    this.peers = { sources: 0, clients: 1, sourceList: [] };
    this.pending = new Map();
    this.snapshotTimers = new Map();
    this.gcTimer = null;
    this.started = false;
    this.onServerSource = this.onServerSource.bind(this);
    this.onServerGone = this.onServerGone.bind(this);
    this.onServerData = this.onServerData.bind(this);
  }

  // ------------------------------------------------------------ 生命周期

  async start() {
    if (this.started) return;
    this.started = true;
    this.server.on("source", this.onServerSource);
    this.server.on("sourceGone", this.onServerGone);
    for (const event of ["state", "lines", "timeSync", "command-result"]) this.server.on(event, this.onServerData);
    this.gcTimer = setInterval(() => this.gcTombstones(Date.now()), TOMBSTONE_GC_MS);
    if (this.gcTimer.unref) this.gcTimer.unref();
    try {
      const info = await this.server.start();
      this.info = info;
      console.log(`[bridge] listening on http://${info.host}:${info.port}; secret=${info.secret}`);
      this.connected = true;
      this.emit("connection", { connected: true, reason: "本地 Bridge 已启动", info });
    } catch (err) {
      this.connected = false;
      this.emit("connection", { connected: false, reason: err.message });
    }
  }

  async stop() {
    if (!this.started) return;
    this.started = false;
    this.server.removeListener("source", this.onServerSource);
    this.server.removeListener("sourceGone", this.onServerGone);
    for (const event of ["state", "lines", "timeSync", "command-result"]) this.server.removeListener(event, this.onServerData);
    if (this.gcTimer) clearInterval(this.gcTimer);
    this.gcTimer = null;
    for (const timer of this.snapshotTimers.values()) clearTimeout(timer);
    this.snapshotTimers.clear();
    await this.server.stop();
    this.connected = false;
    this.sources.clear();
    this.tombstones.clear();
    this.activeSourceId = null;
    for (const pending of this.pending.values()) pending.reject(new Error("Bridge 已关闭"));
    this.pending.clear();
    this.emit("connection", { connected: false, reason: "Bridge 已关闭" });
  }

  // ------------------------------------------------------------ 序号与 epoch

  /**
   * 旧 epoch / 旧 seq 的消息一律拒收. 没带序号的旧版脚本消息全部接受.
   * @returns {boolean} 是否应当处理这条消息
   */
  acceptSequence(slot, data) {
    const epoch = typeof data.epoch === "string" ? data.epoch : "";
    if (epoch) {
      if (epoch === slot.previousEpoch) {
        slot.dropped += 1;
        debug("drop stale epoch", slot.sourceId, epoch);
        return false;
      }
      if (epoch !== slot.epoch) {
        debug("epoch", slot.sourceId, slot.epoch || "(none)", "->", epoch);
        slot.previousEpoch = slot.epoch;
        slot.epoch = epoch;
        slot.lastSeq = -1;
      }
    }
    if (Number.isFinite(data.seq)) {
      if (data.seq <= slot.lastSeq) {
        slot.dropped += 1;
        debug("drop stale seq", slot.sourceId, data.kind || data.type || "source", data.seq, "<=", slot.lastSeq);
        return false;
      }
      slot.lastSeq = data.seq;
    }
    return true;
  }

  /** 记录播放状态的变迁时刻, 供活跃源策略判断「谁最近开始播放」 */
  markPlaying(slot, playing, now) {
    const wasPlaying = Boolean(slot.state && slot.state.playing);
    if (playing) {
      if (!wasPlaying || !slot.playingSince) slot.playingSince = now;
      slot.lastPlayingAt = now;
    }
    slot.lastStateAt = now;
  }

  // ------------------------------------------------------------ 服务端事件

  onServerSource(data) {
    if (!data || typeof data.sourceId !== "string") return;
    const now = Date.now();
    const slot = this.ensureSource(data.sourceId, now);
    if (!slot || !this.acceptSequence(slot, data)) return;
    Object.assign(slot, {
      title: data.title || "",
      workTitle: data.workTitle || "",
      hidden: Boolean(data.hidden),
      lastSeenAt: now,
    });
    // 新版脚本的心跳带播放状态, 可作为 state 丢失时的纠正
    if (typeof data.playing === "boolean" && slot.state) {
      this.markPlaying(slot, data.playing, now);
      slot.state = Object.assign({}, slot.state, { playing: data.playing });
    }
    if (!slot.lastStateAt || !slot.lastLinesAt) this.scheduleSnapshotRequest(slot.sourceId);
    this.recomputeActive(now);
    this.emit("peers", this.peerSnapshot());
    this.emit("snapshot");
  }

  onServerGone(data) {
    if (!data || !data.sourceId) return;
    const slot = this.sources.get(data.sourceId);
    if (!slot) return;
    const now = Date.now();
    debug("gone", data.sourceId, data.reason || "");
    slot.alive = false;
    slot.goneAt = now;
    this.sources.delete(data.sourceId);
    this.tombstones.set(data.sourceId, slot);
    this.cancelSnapshotRequest(data.sourceId);
    this.recomputeActive(now);
    this.emit("sourceGone", data);
    this.emit("peers", this.peerSnapshot());
  }

  onServerData(data) {
    if (!data || typeof data !== "object") return;
    if (data.type === "commandResult" || data.requestId) {
      const pending = this.pending.get(data.requestId);
      if (pending) {
        this.pending.delete(data.requestId);
        if (data.ok === false) pending.reject(new Error(data.error || "命令失败"));
        else pending.resolve(data);
      }
      return;
    }
    const now = Date.now();
    const slot = this.ensureSource(data.sourceId, now);
    if (!slot || !this.acceptSequence(slot, data)) return;
    slot.lastSeenAt = now;
    const eventName = data.kind || data.type;
    if (eventName === "state") {
      const state = data.state || data;
      this.markPlaying(slot, Boolean(state.playing), now);
      slot.state = state;
    } else if (eventName === "lines") {
      slot.lines = Array.isArray(data.lines) ? data.lines : [];
      slot.linesRev = Number.isFinite(data.linesRev) ? data.linesRev : slot.linesRev + 1;
      slot.linesHash = typeof data.hash === "string" ? data.hash : "";
      slot.lastLinesAt = now;
    } else if (eventName === "timeSync") {
      slot.timeSync = data;
      if (slot.state) {
        this.markPlaying(slot, Boolean(data.playing), now);
        slot.state = Object.assign({}, slot.state, { playing: data.playing, currentTime: data.currentTime });
      }
    } else {
      return;
    }
    // 先重算再转发: 让这条消息所属的源如果因此变活跃, 消息本身也能到达悬浮歌词
    this.recomputeActive(now);
    if (eventName === "state") this.emit("state", slot.state);
    else this.emit(eventName, data);
  }

  // ------------------------------------------------------------ 槽位

  ensureSource(sourceId, now) {
    if (!sourceId || typeof sourceId !== "string") return null;
    const existing = this.sources.get(sourceId);
    if (existing) return existing;
    const tombstone = this.tombstones.get(sourceId);
    if (tombstone) {
      this.tombstones.delete(sourceId);
      tombstone.alive = true;
      tombstone.goneAt = 0;
      this.sources.set(sourceId, tombstone);
      debug("restored", sourceId);
      this.scheduleSnapshotRequest(sourceId);
      this.emit("sourceRestored", { sourceId });
      return tombstone;
    }
    const slot = emptySource(sourceId);
    this.sources.set(sourceId, slot);
    this.scheduleSnapshotRequest(sourceId);
    return slot;
  }

  gcTombstones(now) {
    for (const [sourceId, slot] of this.tombstones) {
      if (now - (slot.goneAt || 0) > this.tombstoneTtlMs) this.tombstones.delete(sourceId);
    }
  }

  getSource(sourceId) { return sourceId ? this.sources.get(sourceId) || null : null; }
  getActive() { return this.getSource(this.activeSourceId); }
  listSources() { return Array.from(this.sources.values()); }
  hasSource() { return this.sources.size > 0; }

  recomputeActive(now) {
    const previous = this.activeSourceId;
    this.activeSourceId = selectActive(this.listSources(), previous, now || Date.now());
    if (previous !== this.activeSourceId) {
      debug("active", previous, "->", this.activeSourceId);
      const active = this.getActive();
      this.emit("activeSource", { sourceId: this.activeSourceId, state: active ? active.state : null });
    }
  }

  peerSnapshot() {
    const now = Date.now();
    const sourceList = this.listSources().map((s) => ({
      sourceId: s.sourceId,
      title: s.title,
      workTitle: s.workTitle,
      playing: isPlaying(s, now),
      hidden: s.hidden,
    }));
    this.peers = { sources: sourceList.length, clients: 1, sourceList };
    return Object.assign({}, this.peers, { activeSourceId: this.activeSourceId });
  }

  // ------------------------------------------------------------ 快照请求

  /**
   * 某路刚出现（或从 tombstone 恢复）但还没送来完整状态时, 过一小会儿主动要一次.
   * 延迟是为了给新版脚本的 onopen 自动重发留出时间, 避免重复.
   */
  scheduleSnapshotRequest(sourceId) {
    if (this.snapshotTimers.has(sourceId)) return;
    const scheduledAt = Date.now();
    const timer = setTimeout(() => {
      this.snapshotTimers.delete(sourceId);
      const slot = this.sources.get(sourceId);
      if (!slot) return;
      // 排队期间它自己已经把歌词送来了(新版脚本 onopen 会重发), 不必再要
      if (slot.lastLinesAt >= scheduledAt) return;
      this.requestSnapshot(sourceId);
    }, this.snapshotRequestDelayMs);
    if (timer.unref) timer.unref();
    this.snapshotTimers.set(sourceId, timer);
  }

  cancelSnapshotRequest(sourceId) {
    const timer = this.snapshotTimers.get(sourceId);
    if (timer) clearTimeout(timer);
    this.snapshotTimers.delete(sourceId);
  }

  /** 向某路（默认活跃源）索要完整现场; 失败只记日志, 不打扰用户 */
  requestSnapshot(sourceId) {
    const target = sourceId || this.activeSourceId;
    if (!target) return Promise.resolve(null);
    debug("requestSnapshot", target);
    return this.sendCommand({ type: "requestSnapshot" }, target).catch((err) => {
      debug("requestSnapshot failed", target, err.message);
      return null;
    });
  }

  // ------------------------------------------------------------ 命令

  sendCommand(command, targetSourceId) {
    const sourceId = targetSourceId || this.activeSourceId;
    if (!sourceId) return Promise.reject(new Error("没有可用的网页音源"));
    const requestId = (globalThis.crypto && crypto.randomUUID) ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`;
    const payload = Object.assign({}, command, { requestId, sourceId });
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(new Error("网页端命令超时"));
      }, COMMAND_TIMEOUT_MS);
      this.pending.set(requestId, {
        resolve: (value) => { clearTimeout(timer); resolve(value); },
        reject: (err) => { clearTimeout(timer); reject(err); },
      });
      try {
        this.server.send(sourceId, "command", payload);
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(requestId);
        debug("send failed", sourceId, command.type, err.message);
        reject(err);
      }
    });
  }

  getInfo() { return this.server.currentConfig(); }
  reconfigure(port, secret) { return this.server.reconfigure(port, secret); }

  // ------------------------------------------------------------ 诊断

  /** 托盘「诊断信息」用的纯文本, 便于用户在反馈问题时直接粘贴 */
  diagnostics() {
    const now = Date.now();
    const connections = typeof this.server.describeSources === "function" ? this.server.describeSources() : [];
    const lines = [
      `Bridge: ${this.connected ? "运行中" : "未启动"} ${this.info ? `${this.info.host}:${this.info.port}` : ""}`,
      `活跃源: ${this.activeSourceId || "(无)"}`,
      `已知源: ${this.sources.size}, tombstone: ${this.tombstones.size}, 待处理命令: ${this.pending.size}`,
      "",
    ];
    for (const slot of this.listSources()) {
      const conn = connections.find((c) => c.sourceId === slot.sourceId) || {};
      const track = (slot.state && slot.state.track) || {};
      const stale = slot.state && slot.state.playing && !isPlaying(slot, now) ? ` [陈旧 >${PLAYING_STALE_MS}ms]` : "";
      lines.push(
        `${slot.sourceId === this.activeSourceId ? "* " : "  "}${slot.sourceId}`,
        `    标题: ${slot.title || slot.workTitle || "(无)"}${slot.hidden ? " [后台]" : ""}`,
        `    曲目: ${track.title || "(无)"} hash=${track.hash || "-"} 歌词 ${slot.lines.length} 行 (hash=${slot.linesHash || "-"}, rev=${slot.linesRev})`,
        `    播放: ${slot.state ? (slot.state.playing ? "playing" : "paused") : "(无状态)"}${stale}`,
        `    最近状态 ${slot.lastStateAt ? `${now - slot.lastStateAt}ms 前` : "从未"}, 最近歌词 ${slot.lastLinesAt ? `${now - slot.lastLinesAt}ms 前` : "从未"}, 丢弃乱序 ${slot.dropped}`,
        `    SSE: ${conn.sse ? "在线" : "离线"}, epoch=${slot.epoch || "-"}, seq=${slot.lastSeq}`,
      );
    }
    return lines.join("\n");
  }
}

module.exports = new BridgeClient();
module.exports.BridgeClient = BridgeClient;
