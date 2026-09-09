"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("events");
const { BridgeClient } = require("../main/bridge-client");

const A = "aaaaaaaa-1111-2222-3333-444444444444";
const B = "bbbbbbbb-1111-2222-3333-444444444444";

/** 假服务端: 只负责发事件与记录 send 调用 */
class FakeServer extends EventEmitter {
  constructor() {
    super();
    this.sent = [];
    this.online = new Set();
  }
  async start() { return { host: "127.0.0.1", port: 0, secret: "" }; }
  async stop() {}
  currentConfig() { return { host: "127.0.0.1", port: 0, secret: "" }; }
  describeSources() { return []; }
  send(sourceId, event, data) {
    if (!this.online.has(sourceId)) throw new Error("网页端未连接");
    this.sent.push({ sourceId, event, data });
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function withClient(fn, options) {
  const server = new FakeServer();
  const client = new BridgeClient(server, Object.assign({ snapshotRequestDelayMs: 20 }, options || {}));
  await client.start();
  try {
    await fn(client, server);
  } finally {
    await client.stop();
  }
}

function state(sourceId, epoch, seq, playing, extra) {
  return Object.assign(
    { sourceId, epoch, seq, kind: "state", playing, currentTime: 1, track: { hash: "1/0", title: "t" }, at: Date.now() },
    extra || {},
  );
}

test("乱序到达的 timeSync 不会把已暂停的源改回播放", async () => {
  await withClient(async (client, server) => {
    server.emit("state", state(A, "e1", 10, true));
    server.emit("state", state(A, "e1", 12, false));
    // seq 11 的 timeSync 迟到
    server.emit("timeSync", { sourceId: A, epoch: "e1", seq: 11, kind: "timeSync", playing: true, currentTime: 2, at: Date.now() });
    const slot = client.getSource(A);
    assert.equal(slot.state.playing, false);
    assert.equal(slot.dropped, 1);
  });
});

test("新 epoch 重置序号, 旧 epoch 的消息被丢弃", async () => {
  await withClient(async (client, server) => {
    server.emit("state", state(A, "e1", 100, true));
    server.emit("state", state(A, "e2", 1, false));
    assert.equal(client.getSource(A).state.playing, false);
    server.emit("state", state(A, "e1", 101, true));
    assert.equal(client.getSource(A).state.playing, false, "旧 epoch 的消息不应生效");
    assert.equal(client.getSource(A).lastSeq, 1);
  });
});

test("不带序号的旧版脚本消息全部接受", async () => {
  await withClient(async (client, server) => {
    server.emit("state", { sourceId: A, kind: "state", playing: true, track: {} });
    server.emit("state", { sourceId: A, kind: "state", playing: false, track: {} });
    assert.equal(client.getSource(A).state.playing, false);
  });
});

test("先重算活跃源再转发: 让 B 变活跃的那条 state 本身会被转发", async () => {
  await withClient(async (client, server) => {
    server.emit("state", state(A, "e1", 1, false));
    assert.equal(client.activeSourceId, A);
    const forwarded = [];
    client.on("state", (data) => forwarded.push({ sourceId: data.sourceId, active: client.activeSourceId }));
    server.emit("state", state(B, "e1", 1, true));
    assert.equal(client.activeSourceId, B);
    assert.deepEqual(forwarded, [{ sourceId: B, active: B }]);
  });
});

test("A 播放 B 暂停时活跃源是 A, 与注册顺序无关", async () => {
  await withClient(async (client, server) => {
    server.emit("source", { sourceId: B, epoch: "eb", seq: 1, title: "B" });
    server.emit("state", state(B, "eb", 2, false));
    server.emit("source", { sourceId: A, epoch: "ea", seq: 1, title: "A" });
    server.emit("state", state(A, "ea", 2, true));
    assert.equal(client.activeSourceId, A);
    // B 的心跳继续到来也不应抢走活跃源
    server.emit("source", { sourceId: B, epoch: "eb", seq: 3, title: "B", playing: false });
    assert.equal(client.activeSourceId, A);
  });
});

test("同曲双开: B 暂停 A 播放, 不会在两路之间翻转", async () => {
  await withClient(async (client, server) => {
    server.emit("state", state(B, "eb", 1, true));
    server.emit("state", state(B, "eb", 2, false));
    server.emit("state", state(A, "ea", 1, true));
    const switches = [];
    client.on("activeSource", (d) => switches.push(d.sourceId));
    for (let i = 0; i < 20; i += 1) {
      server.emit("timeSync", { sourceId: A, epoch: "ea", seq: 2 + i, kind: "timeSync", playing: true, currentTime: i, at: Date.now() });
      server.emit("source", { sourceId: B, epoch: "eb", seq: 3 + i, title: "B", playing: false });
    }
    assert.equal(client.activeSourceId, A);
    assert.deepEqual(switches, []);
  });
});

test("源消失后 5 分钟内回来会恢复歌词并自动请求快照", async () => {
  await withClient(async (client, server) => {
    server.online.add(A);
    server.emit("state", state(A, "e1", 1, false));
    server.emit("lines", { sourceId: A, epoch: "e1", seq: 2, kind: "lines", lines: [{ time: 0, text: "hi" }], linesRev: 1, hash: "1/0" });
    await sleep(40);
    server.sent.length = 0;

    server.emit("sourceGone", { sourceId: A, reason: "timeout" });
    assert.equal(client.getSource(A), null);
    assert.equal(client.activeSourceId, null);

    server.emit("source", { sourceId: A, epoch: "e1", seq: 3, title: "A" });
    const slot = client.getSource(A);
    assert.ok(slot, "应从 tombstone 恢复");
    assert.equal(slot.lines.length, 1, "歌词应立即恢复");
    assert.equal(client.activeSourceId, A);

    await sleep(60);
    const snapshotRequests = server.sent.filter((s) => s.data.type === "requestSnapshot" && s.sourceId === A);
    assert.equal(snapshotRequests.length, 1);
  });
});

test("刚出现的源若在延迟内送来了歌词, 则不再额外请求快照", async () => {
  await withClient(async (client, server) => {
    server.online.add(A);
    server.emit("source", { sourceId: A, epoch: "e1", seq: 1, title: "A" });
    server.emit("state", state(A, "e1", 2, true));
    server.emit("lines", { sourceId: A, epoch: "e1", seq: 3, kind: "lines", lines: [], linesRev: 1, hash: "1/0" });
    await sleep(60);
    assert.equal(server.sent.filter((s) => s.data.type === "requestSnapshot").length, 0);
  });
});

test("网页端未连接时 sendCommand 以可读原因拒绝", async () => {
  await withClient(async (client, server) => {
    server.emit("state", state(A, "e1", 1, true));
    await assert.rejects(client.sendCommand({ type: "toggle" }), /网页端未连接/);
    await assert.rejects(client.sendCommand({ type: "toggle" }, "nope"), /网页端未连接/);
  });
});

test("diagnostics 输出包含活跃源与各源状态", async () => {
  await withClient(async (client, server) => {
    server.emit("state", state(A, "e1", 1, true));
    const text = client.diagnostics();
    assert.match(text, /活跃源: aaaaaaaa/);
    assert.match(text, /playing/);
  });
});
