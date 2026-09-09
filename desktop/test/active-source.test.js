"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { selectActive, isPlaying, PLAYING_STALE_MS } = require("../main/active-source");

const NOW = 1_700_000_000_000;

function slot(sourceId, overrides) {
  return Object.assign(
    { sourceId, alive: true, state: null, lastStateAt: 0, playingSince: 0, lastPlayingAt: 0 },
    overrides || {},
  );
}

function playing(sourceId, since, lastStateAt) {
  return slot(sourceId, {
    state: { playing: true },
    playingSince: since,
    lastPlayingAt: lastStateAt,
    lastStateAt,
  });
}

function paused(sourceId, lastPlayingAt) {
  return slot(sourceId, { state: { playing: false }, lastStateAt: NOW, lastPlayingAt: lastPlayingAt || 0 });
}

test("isPlaying: 状态新鲜且 playing 才算播放", () => {
  assert.equal(isPlaying(playing("a", NOW - 100, NOW - 100), NOW), true);
  assert.equal(isPlaying(paused("a"), NOW), false);
  assert.equal(isPlaying(null, NOW), false);
});

test("声称播放但超过 3s 没有更新的源视为暂停", () => {
  const stale = playing("a", NOW - 60_000, NOW - PLAYING_STALE_MS - 1);
  assert.equal(isPlaying(stale, NOW), false);
});

test("一路播放一路暂停: 无论注册顺序, 活跃源都是播放的那一路", () => {
  const b = paused("b");
  const a = playing("a", NOW - 1000, NOW - 200);
  assert.equal(selectActive([b, a], "b", NOW), "a");
  assert.equal(selectActive([a, b], "b", NOW), "a");
});

test("B 的 playing 标记陈旧时不会抢走正在播放的 A", () => {
  const a = playing("a", NOW - 500, NOW - 100);
  const bStale = playing("b", NOW - 10_000, NOW - 5000);
  assert.equal(selectActive([bStale, a], "b", NOW), "a");
});

test("两路同时播放时取最近开始播放的那一路", () => {
  const a = playing("a", NOW - 5000, NOW - 100);
  const b = playing("b", NOW - 1000, NOW - 100);
  assert.equal(selectActive([a, b], "a", NOW), "b");
});

test("当前源仍在播放且开始得更晚时保持不变", () => {
  const a = playing("a", NOW - 1000, NOW - 100);
  const b = playing("b", NOW - 5000, NOW - 100);
  assert.equal(selectActive([a, b], "a", NOW), "a");
});

test("无人播放时保留当前活跃源, 不按插入顺序跳来跳去", () => {
  const a = paused("a", NOW - 30_000);
  const b = paused("b", NOW - 1000);
  assert.equal(selectActive([b, a], "a", NOW), "a");
  assert.equal(selectActive([a, b], "b", NOW), "b");
});

test("无人播放且当前源消失时取最近播放过的一路", () => {
  const a = paused("a", NOW - 30_000);
  const b = paused("b", NOW - 1000);
  assert.equal(selectActive([a, b], "gone", NOW), "b");
});

test("已消失(alive=false)的源不会被选中", () => {
  const gone = playing("gone", NOW - 100, NOW - 100);
  gone.alive = false;
  const a = paused("a");
  assert.equal(selectActive([gone, a], "gone", NOW), "a");
  assert.equal(selectActive([gone], "gone", NOW), null);
});

test("没有任何源时返回 null", () => {
  assert.equal(selectActive([], null, NOW), null);
});
