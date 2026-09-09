// ==UserScript==
// @name         Kikoeru Desktop Lyrics Adapter
// @namespace    kikoeru-desktop-lyrics
// @version      2.1.0
// @description  将 Kikoeru 播放器状态和歌词同步到独立 Electron 桌面歌词
// @match        http://127.0.0.1:8888/*
// @match        http://127.0.0.1:8889/*
// @grant        GM_registerMenuCommand
// @grant        GM_xmlhttpRequest
// @grant        unsafeWindow
// @connect      127.0.0.1
// @connect      localhost
// @author       ErrorRua
// ==/UserScript==

/**
 * 适配 kikoeru-express 0.6.x 自带前端 (Vue 2 + Quasar + Vuex).
 *
 * 数据全部来自 Vuex 的 AudioPlayer 模块, 页面用 axios 请求接口, 因此不再包装 fetch:
 *   state.AudioPlayer.playing / currentTime / duration / lyricLines / lyricOffsetSeconds
 *   state.AudioPlayer.playWorkId / queueIndex
 *   getters["AudioPlayer/currentPlayingFile"] -> { hash: "作品ID/音轨序号", title, subtitle, workTitle }
 * 播放控制通过 commit AudioPlayer 的 mutation 完成, 与页面自身按钮走同一条路.
 *
 * 协议 v2: 每条上报带 epoch(本次页面加载) 与递增 seq, 桌面端据此丢弃乱序/旧实例的消息;
 * 连接建立、被要求快照、页面重新可见时都会强制重发歌词, 不再依赖「歌词有变化」.
 */
;(function () {
  "use strict"

  var STORAGE_KEY = "kikoeru-desktop-lyrics-source-id"
  var BRIDGE_KEY = "kikoeru-desktop-lyrics-bridge"
  var PROTOCOL_VERSION = 2
  var TICK_MS = 250
  var TIME_SYNC_MS = 500
  var HEARTBEAT_MS = 5000
  /** 状态即使没变化也至少每隔这么久推一次, 用来纠正丢失的暂停/播放 */
  var STATE_REFRESH_MS = 2000
  /** 服务端每 10s 发一次 ping, 超过这么久没收到就当连接半开 */
  var PING_TIMEOUT_MS = 30000
  var WATCHDOG_MS = 5000
  var RECONNECT_MS = 1500
  var REQUEST_TIMEOUT_MS = 5000
  var STORE_WAIT_MS = 250

  // ------------------------------------------------------------------ 身份

  // 每次页面加载一个 epoch: 刷新页面后旧实例迟到的 closed 不会误删新实例
  var epoch = Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 8)
  var seq = 0
  var sourceId = ""

  var LOCK_PREFIX = "kikoeru-desktop-lyrics-lock:"
  var CHANNEL_NAME = "kikoeru-desktop-lyrics"
  var LOCK_TTL_MS = 6000
  var LOCK_BEAT_MS = 2000
  var CLAIM_WAIT_MS = 150

  function newSourceId() {
    return crypto.randomUUID
      ? crypto.randomUUID()
      : String(Date.now()) + Math.random().toString(16).slice(2)
  }
  function readLock(id) {
    try {
      return JSON.parse(localStorage.getItem(LOCK_PREFIX + id) || "null")
    } catch (_err) {
      return null
    }
  }
  function writeLock() {
    if (!sourceId) return
    try {
      localStorage.setItem(LOCK_PREFIX + sourceId, JSON.stringify({ epoch: epoch, at: Date.now() }))
    } catch (_err) {}
  }
  function clearLock() {
    if (!sourceId) return
    try {
      var lock = readLock(sourceId)
      if (lock && lock.epoch === epoch) localStorage.removeItem(LOCK_PREFIX + sourceId)
    } catch (_err) {}
  }
  var channel = null
  try {
    channel = typeof BroadcastChannel === "function" ? new BroadcastChannel(CHANNEL_NAME) : null
  } catch (_err) {
    channel = null
  }

  /**
   * 「复制标签页」会把 sessionStorage 一起复制, 两个页面就会共用同一个 sourceId,
   * 桌面端把它们当成同一路, 状态互相覆盖、歌词错乱. 启动时先确认这个 id 没被别的活页面占着:
   * 先看 localStorage 里的心跳锁, 再通过 BroadcastChannel 问一声, 有人应答就换新 id.
   * 刷新页面时旧实例会在 pagehide 清锁, 因此刷新不会换 id, 选择窗与桌面端缓存都能接上.
   */
  function claimSourceId() {
    var candidate = sessionStorage.getItem(STORAGE_KEY) || ""
    var lock = candidate ? readLock(candidate) : null
    if (!candidate || (lock && lock.epoch !== epoch && Date.now() - lock.at < LOCK_TTL_MS)) candidate = newSourceId()
    return new Promise(function (resolve) {
      if (!channel) return resolve(candidate)
      var taken = false
      var onMessage = function (event) {
        var msg = event.data || {}
        if (msg.type === "taken" && msg.sourceId === candidate && msg.epoch !== epoch) taken = true
      }
      channel.addEventListener("message", onMessage)
      channel.postMessage({ type: "claim", sourceId: candidate, epoch: epoch })
      setTimeout(function () {
        channel.removeEventListener("message", onMessage)
        resolve(taken ? newSourceId() : candidate)
      }, CLAIM_WAIT_MS)
    }).then(function (id) {
      sourceId = id
      sessionStorage.setItem(STORAGE_KEY, id)
      writeLock()
      if (channel)
        channel.addEventListener("message", function (event) {
          var msg = event.data || {}
          if (msg.type === "claim" && msg.sourceId === sourceId && msg.epoch !== epoch)
            channel.postMessage({ type: "taken", sourceId: sourceId, epoch: epoch })
        })
      return id
    })
  }

  // ------------------------------------------------------------------ 配置

  var config = null
  try {
    config = JSON.parse(localStorage.getItem(BRIDGE_KEY) || "null")
  } catch (_err) {
    config = null
  }
  function saveConfig() {
    var value = prompt(
      "请输入 Electron Bridge 地址（例如 http://127.0.0.1:18765）",
      (config && config.url) || "http://127.0.0.1:18765",
    )
    if (!value) return
    var secret = prompt("请输入 Bridge Secret（可留空）", (config && config.secret) || "")
    if (secret === null) return
    config = { url: value.replace(/\/$/, ""), secret: secret }
    localStorage.setItem(BRIDGE_KEY, JSON.stringify(config))
    connect()
  }
  if (typeof GM_registerMenuCommand === "function")
    GM_registerMenuCommand("配置 Electron Bridge", saveConfig)

  // ------------------------------------------------------------------ Bridge 请求

  function bridgeRequest(path, body) {
    if (!config || !config.url) return Promise.reject(new Error("未配置 Bridge"))
    var url = config.url + path
    var headers = {
      Authorization: "Bearer " + (config.secret || ""),
      "Content-Type": "application/json",
    }
    return new Promise(function (resolve, reject) {
      var done = false
      var timer = setTimeout(function () {
        finish(reject, new Error("Bridge 请求超时"))
      }, REQUEST_TIMEOUT_MS)
      function finish(fn, value) {
        if (done) return
        done = true
        clearTimeout(timer)
        fn(value)
      }
      function handleText(status, text) {
        try {
          var value = JSON.parse(text)
          if (status >= 200 && status < 300) finish(resolve, value)
          else finish(reject, new Error("Bridge HTTP " + status))
        } catch (e) {
          finish(reject, e)
        }
      }
      if (typeof GM_xmlhttpRequest === "function") {
        GM_xmlhttpRequest({
          method: body ? "POST" : "GET",
          url: url,
          data: body ? JSON.stringify(body) : undefined,
          headers: headers,
          onload: function (r) { handleText(r.status, r.responseText) },
          onerror: function () { finish(reject, new Error("Bridge 网络错误")) },
          ontimeout: function () { finish(reject, new Error("Bridge 请求超时")) },
        })
      } else {
        fetch(url, { method: body ? "POST" : "GET", headers: headers, body: body ? JSON.stringify(body) : undefined })
          .then(function (r) { return r.text().then(function (t) { handleText(r.status, t) }) })
          .catch(function (e) { finish(reject, e) })
      }
    })
  }

  var connected = false
  var lastFailureLogAt = 0
  function post(path, payload) {
    if (!config || !config.url || !sourceId) return Promise.resolve()
    seq += 1
    var body = Object.assign({ sourceId: sourceId, epoch: epoch, seq: seq, protocol: PROTOCOL_VERSION }, payload || {})
    return bridgeRequest(path, body).catch(function (err) {
      var now = Date.now()
      if (now - lastFailureLogAt > 30000) {
        lastFailureLogAt = now
        console.warn("[desktop-lyrics] 上报失败:", path, err && err.message)
      }
    })
  }

  /**
   * 页面卸载时的 closed 用 sendBeacon 发: 卸载阶段的普通请求经常发不出去,
   * 桌面端就会留下一个「离线」的幽灵源直到 TTL. Beacon 只能发简单请求, secret 走 query.
   */
  function postClosed() {
    if (!config || !config.url || !sourceId) return
    seq += 1
    var body = JSON.stringify({ sourceId: sourceId, epoch: epoch, seq: seq, protocol: PROTOCOL_VERSION, closed: true })
    var sent = false
    try {
      if (navigator.sendBeacon)
        sent = navigator.sendBeacon(config.url + "/source?secret=" + encodeURIComponent(config.secret || ""), body)
    } catch (_err) {}
    if (!sent) bridgeRequest("/source", JSON.parse(body)).catch(function () {})
  }

  // ------------------------------------------------------------------ Kikoeru 页面读取

  function store() {
    var app = document.querySelector("#q-app")
    var vm = app && (app.__vue__ || (app.__vueParentComponent && app.__vueParentComponent.proxy))
    return (vm && vm.$store) || null
  }
  function player() {
    var s = store()
    return (s && s.state && s.state.AudioPlayer) || null
  }
  function currentFile() {
    var s = store()
    return (s && s.getters && s.getters["AudioPlayer/currentPlayingFile"]) || null
  }
  function commit(name, payload) {
    var s = store()
    if (!s || !s._mutations || !s._mutations[name] || typeof s.commit !== "function") return false
    try {
      s.commit(name, payload)
      return true
    } catch (_err) {
      return false
    }
  }
  /** 页面的 plyr 媒体元素; 每次都重新找, 切换音视频源时元素会被替换 */
  function findMedia() {
    var list = Array.prototype.slice.call(document.querySelectorAll("audio,video"))
    return (
      list.filter(function (el) { return !el.paused && !el.ended })[0] ||
      list.filter(function (el) { return el.readyState > 0 })[0] ||
      list[0] ||
      null
    )
  }
  function jwtToken() {
    try {
      // Quasar LocalStorage 存字符串会加 "__q_strn|" 前缀
      var raw = localStorage.getItem("jwt-token") || ""
      return raw.replace(/^__q_strn\|/, "")
    } catch (_err) {
      return ""
    }
  }
  function pageFetchJson(url, options) {
    var opts = Object.assign({ credentials: "include" }, options || {})
    var headers = Object.assign({}, opts.headers || {})
    var token = jwtToken()
    if (token) headers.Authorization = "Bearer " + token
    opts.headers = headers
    return fetch(url, opts).then(function (response) {
      if (!response.ok) throw new Error("Kikoeru API HTTP " + response.status)
      return response.json()
    })
  }

  function track() {
    var file = currentFile() || {}
    var p = player() || {}
    return {
      title: file.title || "",
      subtitle: file.subtitle || "",
      workTitle: file.workTitle || "",
      hash: file.hash || "",
      workId: Number(p.playWorkId) || 0,
      trackIndex: Number(p.queueIndex) || 0,
    }
  }
  function lines() {
    var p = player()
    return p && Array.isArray(p.lyricLines) ? p.lyricLines : []
  }
  function normalizedLines(rows) {
    return rows.map(function (line) {
      var timeEnd = Number(line.timeEnd)
      return {
        time: Number(line.time) || 0,
        timeEnd: line.timeEnd !== undefined && Number.isFinite(timeEnd) ? timeEnd : undefined,
        text: String(line.text || ""),
        deleted: line.deleted ? true : undefined,
      }
    })
  }

  // 没在播放时页面标题里没有作品名, 从 /work/:id 路径补一个, 托盘菜单好认
  var workTitle = ""
  var workTitleId = ""
  var workTitleRequest = null
  function getPageWorkId() {
    var match = location.pathname.match(/^\/work\/([^/]+)/)
    return match ? decodeURIComponent(match[1]) : ""
  }
  function pageTitle() {
    var t = track()
    return t.workTitle || workTitle || document.title
  }
  function refreshWorkTitle() {
    var id = getPageWorkId()
    if (workTitleId !== id) workTitle = ""
    if (!id || (workTitleId === id && workTitle) || (workTitleRequest && workTitleRequest.id === id)) return
    workTitleId = id
    var promise = pageFetchJson("/api/work/" + encodeURIComponent(id))
      .then(function (work) {
        if (workTitleId !== id || !work || !work.title) return
        workTitle = String(work.title)
        pushSource()
      })
      .catch(function () {})
      .then(function () {
        if (workTitleRequest && workTitleRequest.id === id) workTitleRequest = null
      })
    workTitleRequest = { id: id, promise: promise }
  }

  // ------------------------------------------------------------------ 上报

  function statePayload() {
    var p = player()
    var media = findMedia()
    var t = track()
    var playing = p ? Boolean(p.playing) : Boolean(media && !media.paused && !media.ended)
    // store 的 currentTime 来自 timeupdate(约 4Hz); 媒体元素更精确, 但元素被替换时可能是别的元素, 差太多时以 store 为准
    var storeTime = p ? Number(p.currentTime) || 0 : 0
    var mediaTime = media ? Number(media.currentTime) || 0 : 0
    var currentTime = media && Math.abs(mediaTime - storeTime) < 2 ? mediaTime : storeTime
    return {
      kind: "state",
      currentTime: currentTime,
      duration: (p && Number(p.duration)) || (media && Number(media.duration)) || 0,
      playing: playing,
      paused: !playing,
      timestamp: performance.now(),
      at: Date.now(),
      track: t,
      hash: t.hash,
      workId: t.workId,
      trackIndex: t.trackIndex,
      title: pageTitle(),
      hidden: Boolean(document.hidden),
      lyricOffsetSeconds: p ? Number(p.lyricOffsetSeconds) || 0 : 0,
      currentLyricIndex: p ? Number(p.currentLyricLineNumber) : -1,
    }
  }

  var lastStateSig = ""
  var lastStateAt = 0
  function pushState(force) {
    var state = statePayload()
    var sig = JSON.stringify([
      state.currentTime.toFixed(2),
      state.playing,
      state.duration,
      state.hash,
      state.track.title,
      state.lyricOffsetSeconds,
    ])
    var now = Date.now()
    if (force || sig !== lastStateSig || now - lastStateAt >= STATE_REFRESH_MS) {
      lastStateSig = sig
      lastStateAt = now
      post("/state", state)
    }
    if (force) post("/timeSync", Object.assign({}, state, { kind: "timeSync" }))
  }

  var lastLinesSig = ""
  var linesRev = 0
  function pushLines(force) {
    var t = track()
    var rows = normalizedLines(lines())
    var sig = t.hash + "|" + JSON.stringify(rows)
    if (!force && sig === lastLinesSig) return
    lastLinesSig = sig
    linesRev += 1
    post("/lines", {
      kind: "lines",
      lines: rows,
      linesRev: linesRev,
      hash: t.hash,
      workId: t.workId,
      trackIndex: t.trackIndex,
      currentLineNumber: (player() && Number(player().currentLyricLineNumber)) || -1,
    })
  }

  function pushSource(extra) {
    var t = track()
    var p = player()
    post(
      "/source",
      Object.assign(
        {
          title: pageTitle(),
          workTitle: t.workTitle || t.subtitle,
          hash: t.hash,
          workId: t.workId,
          playing: p ? Boolean(p.playing) : false,
          hidden: Boolean(document.hidden),
          site: "kikoeru",
          url: location.href,
        },
        extra || {},
      ),
    )
  }

  /** 连接建立 / 被索要快照 / 页面回到前台: 无条件重发完整现场 */
  function pushEverything() {
    refreshWorkTitle()
    pushSource()
    pushState(true)
    pushLines(true)
  }

  // ------------------------------------------------------------------ 命令

  function result(command, ok, data, error) {
    post("/command-result", {
      type: "commandResult",
      requestId: command.requestId,
      ok: ok,
      data: data === undefined ? null : data,
      error: error || "",
    })
  }

  function seekTo(seconds) {
    if (!Number.isFinite(seconds)) throw new Error("时间无效")
    var target = Math.max(0, seconds)
    if (commit("AudioPlayer/SET_NEW_CURRENT_TIME", target)) return
    var media = findMedia()
    if (!media) throw new Error("播放器不存在")
    media.currentTime = target
  }

  function setPlaying(mode) {
    var p = player()
    var name = mode === "toggle" ? "AudioPlayer/TOGGLE_PLAYING" : mode === "play" ? "AudioPlayer/PLAY" : "AudioPlayer/PAUSE"
    if (p && commit(name)) return
    var media = findMedia()
    if (!media) throw new Error("播放器不存在")
    var shouldPlay = mode === "play" || (mode === "toggle" && media.paused)
    if (shouldPlay) {
      var promise = media.play()
      if (promise && promise.catch) promise.catch(function () {})
    } else media.pause()
  }

  function setLyricLines(rows) {
    var ok = commit("AudioPlayer/SET_LYRIC_LINES", rows)
    commit("AudioPlayer/SET_HAS_LYRIC", rows.length > 0)
    if (!rows.length) commit("AudioPlayer/SET_CURRENT_LYRIC", "")
    return ok
  }

  function handleCommand(command) {
    var data = null
    try {
      switch (command.type) {
        case "seek":
          seekTo(Number(command.seconds))
          pushState(true)
          break
        case "seekToLine": {
          var line = lines()[Number(command.index)]
          if (!line) throw new Error("歌词行不存在")
          seekTo(Number(line.time) / 1000)
          pushState(true)
          break
        }
        case "toggle":
        case "TOGGLE_PLAYING":
          setPlaying("toggle")
          pushState(true)
          break
        case "play":
          setPlaying("play")
          pushState(true)
          break
        case "pause":
          setPlaying("pause")
          pushState(true)
          break
        case "previous":
        case "PREVIOUS_TRACK":
          if (!commit("AudioPlayer/PREVIOUS_TRACK")) throw new Error("上一曲执行失败")
          break
        case "next":
        case "NEXT_TRACK":
          if (!commit("AudioPlayer/NEXT_TRACK")) throw new Error("下一曲执行失败")
          break
        case "requestSnapshot":
          pushEverything()
          data = { state: statePayload(), lines: normalizedLines(lines()) }
          break
        case "setLyricLines":
          // 与网页端 LyricSelection 一致: 改写 store, 页面与桌面端看到同一份歌词
          if (!setLyricLines(Array.isArray(command.lines) ? command.lines : [])) throw new Error("写入歌词失败")
          pushLines(true)
          break
        case "closeLyric":
          setLyricLines([])
          pushLines(true)
          break
        case "queryLyrics":
          // hash 形如 "作品ID/音轨序号", 对应路由 /query-lrc/:id/:index, 不能整体转义
          data = pageFetchJson("/api/media/query-lrc/" + String(command.trackHash || ""))
          break
        case "fetchLyrics":
          data = pageFetchJson("/api/media/fetch-lrc/" + String(command.pathPart || ""))
          break
        case "saveLyrics":
          data = pageFetchJson("/api/media/save-lrc/" + encodeURIComponent(command.workId), {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ writePath: command.writePath, lrc: command.lines }),
          })
          break
        case "windowState":
          // 桌面端窗口开关的通知, 这里只需确认收到
          break
        default:
          throw new Error("未知命令: " + command.type)
      }
    } catch (e) {
      result(command, false, null, e.message || String(e))
      return
    }
    Promise.resolve(data).then(
      function (value) { result(command, true, value, "") },
      function (e) { result(command, false, null, e.message || String(e)) },
    )
  }

  // ------------------------------------------------------------------ SSE 连接

  var eventSource = null
  var retryTimer = null
  var lastPingAt = 0

  function closeEventSource() {
    if (eventSource) {
      try { eventSource.close() } catch (_err) {}
      eventSource = null
    }
    connected = false
  }
  function scheduleReconnect() {
    clearTimeout(retryTimer)
    retryTimer = setTimeout(connect, RECONNECT_MS)
  }
  function connect() {
    if (!config || !config.url) return
    clearTimeout(retryTimer)
    closeEventSource()
    var url =
      config.url +
      "/events?sourceId=" + encodeURIComponent(sourceId) +
      "&epoch=" + encodeURIComponent(epoch) +
      "&secret=" + encodeURIComponent(config.secret || "")
    try {
      eventSource = new EventSource(url)
    } catch (_err) {
      scheduleReconnect()
      return
    }
    lastPingAt = Date.now()
    eventSource.onopen = function () {
      connected = true
      lastPingAt = Date.now()
      pushEverything()
    }
    eventSource.addEventListener("ping", function () {
      lastPingAt = Date.now()
    })
    eventSource.addEventListener("command", function (event) {
      try {
        handleCommand(JSON.parse(event.data))
      } catch (_err) {}
    })
    eventSource.onerror = function () {
      closeEventSource()
      scheduleReconnect()
    }
  }

  // ------------------------------------------------------------------ 媒体元素事件

  var observedMedia = null
  function observeMedia() {
    var next = findMedia()
    if (!next || next === observedMedia) return
    observedMedia = next
    ;["play", "playing", "pause", "seeked", "durationchange", "loadedmetadata", "emptied", "ended"].forEach(
      function (name) {
        next.addEventListener(name, function () {
          if (connected) pushState(true)
        })
      },
    )
  }

  // ------------------------------------------------------------------ 启动

  var storeWaits = 0
  function start() {
    if (!store() || !player()) {
      storeWaits += 1
      // 非 Kikoeru 页面（没有 #q-app 也没有 AudioPlayer 模块）等 30s 后放弃
      if (storeWaits * STORE_WAIT_MS > 30000 && !document.querySelector("#q-app")) return
      setTimeout(start, STORE_WAIT_MS)
      return
    }

    connect()
    observeMedia()

    setInterval(function () {
      observeMedia()
      refreshWorkTitle()
      if (!connected) return
      pushState(false)
      pushLines(false)
    }, TICK_MS)

    setInterval(function () {
      var p = player()
      if (connected && p && p.playing) post("/timeSync", Object.assign({}, statePayload(), { kind: "timeSync" }))
    }, TIME_SYNC_MS)

    setInterval(function () {
      if (connected) pushSource()
    }, HEARTBEAT_MS)

    // 看门狗: 服务端 ping 断了就主动重连, 不等 EventSource 自己发现
    setInterval(function () {
      if (eventSource && Date.now() - lastPingAt > PING_TIMEOUT_MS) connect()
    }, WATCHDOG_MS)

    // sourceId 占用锁的心跳, 让复制出来的标签页知道这个 id 有人在用
    setInterval(writeLock, LOCK_BEAT_MS)

    // 后台标签页的定时器被 Chrome 节流, 回到前台时立刻补一次完整现场
    document.addEventListener("visibilitychange", function () {
      writeLock()
      if (connected) pushEverything()
    })

    window.addEventListener("pagehide", function () {
      clearLock()
      postClosed()
      closeEventSource()
    })
  }

  claimSourceId().then(start)
})()
