"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("http");
const { BridgeServer } = require("../main/bridge-server");

const SOURCE_A = "aaaaaaaa-1111-2222-3333-444444444444";

function postJson(base, path, body) {
  return new Promise((resolve, reject) => {
    const req = http.request(base + path, { method: "POST", headers: { "Content-Type": "application/json" } }, (res) => {
      let raw = "";
      res.on("data", (chunk) => { raw += chunk; });
      res.on("end", () => resolve({ status: res.statusCode, body: raw ? JSON.parse(raw) : null }));
    });
    req.on("error", reject);
    req.end(JSON.stringify(body));
  });
}

/** 打开 SSE 并把事件解析成 {event, data} 列表 */
function openSse(base, sourceId, epoch) {
  return new Promise((resolve, reject) => {
    const events = [];
    const waiters = [];
    const req = http.get(`${base}/events?sourceId=${sourceId}&epoch=${epoch || ""}`, (res) => {
      res.setEncoding("utf8");
      let buffer = "";
      res.on("data", (chunk) => {
        buffer += chunk;
        let index;
        while ((index = buffer.indexOf("\n\n")) >= 0) {
          const block = buffer.slice(0, index);
          buffer = buffer.slice(index + 2);
          if (block.startsWith(":")) continue;
          const event = { event: "message", data: "" };
          for (const line of block.split("\n")) {
            if (line.startsWith("event:")) event.event = line.slice(6).trim();
            else if (line.startsWith("data:")) event.data = line.slice(5).trim();
          }
          events.push(event);
          waiters.splice(0).forEach((fn) => fn());
        }
      });
      resolve({
        res,
        events,
        close: () => req.destroy(),
        waitFor(predicate, timeoutMs) {
          return new Promise((ok, fail) => {
            const timer = setTimeout(() => fail(new Error("等待 SSE 事件超时")), timeoutMs || 2000);
            const check = () => {
              const found = events.find(predicate);
              if (found) {
                clearTimeout(timer);
                ok(found);
                return true;
              }
              return false;
            };
            if (!check()) waiters.push(check);
          });
        },
      });
    });
    req.on("error", reject);
  });
}

function once(emitter, event) {
  return new Promise((resolve) => emitter.once(event, resolve));
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function withServer(options, fn) {
  const server = new BridgeServer(Object.assign({ pingIntervalMs: 40 }, options || {}));
  await server.start({ port: 0, secret: "" });
  const base = `http://127.0.0.1:${server.port}`;
  try {
    await fn(server, base);
  } finally {
    await server.stop();
  }
}

test("/info 返回协议版本 2", async () => {
  await withServer(null, async (_server, base) => {
    const info = await new Promise((resolve, reject) => {
      http.get(base + "/info", (res) => {
        let raw = "";
        res.on("data", (c) => { raw += c; });
        res.on("end", () => resolve(JSON.parse(raw)));
      }).on("error", reject);
    });
    assert.equal(info.ok, true);
    assert.equal(info.bridge.protocol, 2);
  });
});

test("SSE 连接会周期性收到 ping 事件", async () => {
  await withServer(null, async (_server, base) => {
    const sse = await openSse(base, SOURCE_A, "e1");
    const ping = await sse.waitFor((e) => e.event === "ping");
    assert.ok(JSON.parse(ping.data).at > 0);
    sse.close();
  });
});

test("旧 epoch 迟到的 closed 不会删掉刷新后的新页面实例", async () => {
  await withServer(null, async (server, base) => {
    const gone = [];
    server.on("sourceGone", (d) => gone.push(d));
    const stale = [];
    server.on("staleClosed", (d) => stale.push(d));

    await postJson(base, "/source", { sourceId: SOURCE_A, epoch: "old", seq: 1, title: "旧" });
    await postJson(base, "/source", { sourceId: SOURCE_A, epoch: "new", seq: 1, title: "新" });
    // 旧实例 beforeunload 的 closed 晚到
    await postJson(base, "/source", { sourceId: SOURCE_A, epoch: "old", seq: 2, closed: true });
    assert.ok(server.sources.has(SOURCE_A), "新实例应仍然存在");
    assert.equal(gone.length, 0);
    assert.equal(stale.length, 1);

    // 当前实例自己的 closed 才生效
    await postJson(base, "/source", { sourceId: SOURCE_A, epoch: "new", seq: 2, closed: true });
    assert.equal(server.sources.has(SOURCE_A), false);
    assert.equal(gone.length, 1);
    assert.equal(gone[0].reason, "closed");
  });
});

test("旧版脚本不带 epoch 时 closed 照旧生效", async () => {
  await withServer(null, async (server, base) => {
    await postJson(base, "/source", { sourceId: SOURCE_A, title: "legacy" });
    await postJson(base, "/source", { sourceId: SOURCE_A, closed: true });
    assert.equal(server.sources.has(SOURCE_A), false);
  });
});

test("SSE 在线的源不会因心跳超时过期; 断开后才按宽限期过期", async () => {
  await withServer({ sourceTtlMs: 5000, streamClosedGraceMs: 50 }, async (server, base) => {
    const gone = [];
    server.on("sourceGone", (d) => gone.push(d));
    await postJson(base, "/source", { sourceId: SOURCE_A, epoch: "e1", seq: 1 });
    const sse = await openSse(base, SOURCE_A, "e1");
    await sleep(120);
    server.expireSources();
    assert.ok(server.sources.has(SOURCE_A), "SSE 在线时不应过期");
    assert.equal(gone.length, 0);

    const closed = once(server, "streamClosed");
    sse.close();
    await closed;
    await sleep(120);
    server.expireSources();
    assert.equal(server.sources.has(SOURCE_A), false);
    assert.equal(gone.length, 1);
    assert.equal(gone[0].reason, "timeout");
  });
});

test("从未建立 SSE 的源按较长的 TTL 过期", async () => {
  await withServer({ sourceTtlMs: 200, streamClosedGraceMs: 20 }, async (server, base) => {
    await postJson(base, "/source", { sourceId: SOURCE_A, epoch: "e1", seq: 1 });
    await sleep(60);
    server.expireSources();
    assert.ok(server.sources.has(SOURCE_A), "宽限期只对曾有 SSE 的源生效");
    await sleep(200);
    server.expireSources();
    assert.equal(server.sources.has(SOURCE_A), false);
  });
});

test("sendBeacon 形式的 closed（text/plain 正文 + query secret）被接受", async () => {
  const server = new BridgeServer({ pingIntervalMs: 40 });
  await server.start({ port: 0, secret: "s3cret" });
  const base = `http://127.0.0.1:${server.port}`;
  try {
    const gone = [];
    server.on("sourceGone", (d) => gone.push(d));
    const auth = { headers: { "Content-Type": "application/json", Authorization: "Bearer s3cret" } };
    await new Promise((resolve, reject) => {
      const req = http.request(base + "/source", Object.assign({ method: "POST" }, auth), (res) => { res.resume(); res.on("end", resolve); });
      req.on("error", reject);
      req.end(JSON.stringify({ sourceId: SOURCE_A, epoch: "e1", seq: 1 }));
    });
    const status = await new Promise((resolve, reject) => {
      const req = http.request(
        base + "/source?secret=s3cret",
        { method: "POST", headers: { "Content-Type": "text/plain;charset=UTF-8", Origin: "http://127.0.0.1:8888" } },
        (res) => { res.resume(); res.on("end", () => resolve(res.statusCode)); },
      );
      req.on("error", reject);
      req.end(JSON.stringify({ sourceId: SOURCE_A, epoch: "e1", seq: 2, closed: true }));
    });
    assert.equal(status, 200);
    assert.equal(gone.length, 1);
  } finally {
    await server.stop();
  }
});

test("send 在 SSE 断开后抛出「网页端未连接」", async () => {
  await withServer(null, async (server, base) => {
    const sse = await openSse(base, SOURCE_A, "e1");
    server.send(SOURCE_A, "command", { type: "requestSnapshot", requestId: "r1" });
    const cmd = await sse.waitFor((e) => e.event === "command");
    assert.equal(JSON.parse(cmd.data).type, "requestSnapshot");

    const closed = once(server, "streamClosed");
    sse.close();
    await closed;
    assert.throws(() => server.send(SOURCE_A, "command", {}), /网页端未连接/);
  });
});

test("/events 拒绝非法 sourceId", async () => {
  await withServer(null, async (_server, base) => {
    const status = await new Promise((resolve, reject) => {
      http.get(`${base}/events?sourceId=bad`, (res) => { res.resume(); resolve(res.statusCode); }).on("error", reject);
    });
    assert.equal(status, 400);
  });
});
