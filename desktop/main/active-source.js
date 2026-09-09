"use strict";
/**
 * 活跃音源选择策略（纯函数, 无 Electron 依赖, 便于单测）.
 *
 * 多个网页端同时连接时, 悬浮歌词只跟随其中一路. 规则:
 *   1. 正在播放的优先. 「正在播放」要求最近 PLAYING_STALE_MS 内收到过状态, 因为
 *      播放中的网页端每 ≤500ms 就会推一次 state/timeSync; 长时间没消息却声称在播放,
 *      多半是丢包/乱序留下的陈旧标记, 按暂停处理.
 *   2. 多路同时播放时取最近开始播放的那一路 —— 这是用户最新的操作意图.
 *   3. 无人播放时不切换: 保留当前活跃源; 它已消失才退而取最近播放过的一路.
 *
 * 之前按 Map 插入顺序取「第一个」, 源反复过期重注册就会打乱顺序, 导致悬浮歌词在
 * 两路之间来回跳.
 */

const PLAYING_STALE_MS = 3000;

function isPlaying(slot, now) {
  if (!slot || slot.alive === false || !slot.state || !slot.state.playing) {
    return false;
  }
  return now - (slot.lastStateAt || 0) <= PLAYING_STALE_MS;
}

function byRecentPlayStart(a, b) {
  return (b.playingSince || 0) - (a.playingSince || 0);
}

function byRecentActivity(a, b) {
  return (
    (b.lastPlayingAt || 0) - (a.lastPlayingAt || 0) ||
    (b.lastStateAt || 0) - (a.lastStateAt || 0)
  );
}

/**
 * @param {Array} slots 所有已知源（含 alive 标记）
 * @param {string|null} currentId 当前活跃源
 * @param {number} now Date.now()
 * @returns {string|null} 新的活跃源 sourceId
 */
function selectActive(slots, currentId, now) {
  const alive = (slots || []).filter((slot) => slot && slot.alive !== false);
  if (!alive.length) {
    return null;
  }
  const current = alive.find((slot) => slot.sourceId === currentId) || null;
  const playing = alive.filter((slot) => isPlaying(slot, now));

  if (playing.length) {
    const sorted = playing.slice().sort(byRecentPlayStart);
    const newest = sorted[0];
    // 当前源也在播放且开始时间不早于最新者时不切换, 避免同刻开始播放时抖动
    if (
      current &&
      isPlaying(current, now) &&
      (current.playingSince || 0) >= (newest.playingSince || 0)
    ) {
      return current.sourceId;
    }
    return newest.sourceId;
  }

  if (current) {
    return current.sourceId;
  }
  return alive.slice().sort(byRecentActivity)[0].sourceId;
}

module.exports = { selectActive, isPlaying, PLAYING_STALE_MS };
