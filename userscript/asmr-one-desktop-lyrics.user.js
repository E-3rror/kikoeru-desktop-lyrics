// ==UserScript==
// @name         ASMR.ONE Desktop Lyrics
// @namespace    asmr-one-desktop-lyrics
// @version      1.1.0
// @description  将 ASMR.ONE 播放器状态和歌词同步到 Electron 桌面歌词
// @match        https://asmr.one/*
// @match        https://www.asmr.one/*
// @grant        GM_registerMenuCommand
// @grant        GM_xmlhttpRequest
// @grant        unsafeWindow
// @connect      127.0.0.1
// @connect      localhost
// @author       ErrorRua
// ==/UserScript==

;(function () {
  "use strict"

  var BRIDGE_KEY = "asmr-one-desktop-lyrics-bridge"
  var SOURCE_KEY = "asmr-one-desktop-lyrics-source-id"
  var LOCK_PREFIX = "asmr-one-desktop-lyrics-lock:"
  var CHANNEL_NAME = "asmr-one-desktop-lyrics"
  var PROTOCOL_VERSION = 2
  /** 状态即使没变化也至少每隔这么久推一次, 用来纠正丢失的暂停/播放 */
  var STATE_REFRESH_MS = 2000
  /** 服务端每 10s 发一次 ping, 超过这么久没收到就当连接半开 */
  var PING_TIMEOUT_MS = 30000
  var LOCK_TTL_MS = 6000
  var LOCK_BEAT_MS = 2000
  var CLAIM_WAIT_MS = 150

  // 每次页面加载一个 epoch + 递增 seq: 桌面端据此丢弃乱序消息与旧实例迟到的 closed
  var epoch = Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 8)
  var seq = 0
  var sourceId = ""

  function newSourceId() {
    return crypto && crypto.randomUUID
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
   * 「复制标签页」会把 sessionStorage 一起复制, 两个页面就会共用同一个 sourceId.
   * 启动时先看 localStorage 心跳锁, 再通过 BroadcastChannel 问一声, 有人应答就换新 id.
   * 刷新页面时旧实例在 pagehide 清锁, 因此刷新不会换 id.
   */
  function claimSourceId() {
    var candidate = sessionStorage.getItem(SOURCE_KEY) || ""
    var lock = candidate ? readLock(candidate) : null
    if (!candidate || (lock && lock.epoch !== epoch && Date.now() - lock.at < LOCK_TTL_MS)) {
      candidate = newSourceId()
    }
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
      sessionStorage.setItem(SOURCE_KEY, id)
      writeLock()
      if (channel) {
        channel.addEventListener("message", function (event) {
          var msg = event.data || {}
          if (msg.type === "claim" && msg.sourceId === sourceId && msg.epoch !== epoch) {
            channel.postMessage({ type: "taken", sourceId: sourceId, epoch: epoch })
          }
        })
      }
      return id
    })
  }

  var config = null

  try {
    config = JSON.parse(localStorage.getItem(BRIDGE_KEY) || "null")
  } catch (_err) {}

  function saveConfig() {
    var url = prompt(
      "请输入 Electron Bridge 地址",
      (config && config.url) || "http://127.0.0.1:18765",
    )

    if (!url) return

    var secret = prompt(
      "请输入 Bridge Secret（可留空）",
      (config && config.secret) || "",
    )

    if (secret === null) return

    config = {
      url: url.replace(/\/$/, ""),
      secret: secret,
    }

    localStorage.setItem(BRIDGE_KEY, JSON.stringify(config))

    connect()
  }

  if (typeof GM_registerMenuCommand === "function") {
    GM_registerMenuCommand("配置 Electron Bridge", saveConfig)
  }

  var eventSource = null
  var reconnectTimer = null
  var connected = false
  var lastPingAt = 0

  var audio = null
  var lastState = ""
  var lastStateAt = 0
  var lastLines = ""
  var linesRev = 0
  var lastTrack = ""

  function store() {
    var app = document.querySelector("#q-app")
    return app && app.__vue__ && app.__vue__.$store
  }

  function playerState() {
    var s = store()
    return s && s.state.AudioPlayer
  }

  function currentFile() {
    var s = store()
    return s && s.getters["AudioPlayer/currentPlayingFile"]
  }

  function track() {
    var file = currentFile()

    if (!file) {
      return {
        title: "",
        subtitle: "",
        hash: "",
        workId: 0,
        trackIndex: 0,
      }
    }

    var state = playerState()
    var index = 0

    if (state && Array.isArray(state.queue)) {
      index = state.queue.indexOf(file)

      if (index < 0 && file.hash) {
        index = state.queue.findIndex(function (item) {
          return item && item.hash === file.hash
        })
      }

      if (index < 0) index = 0
    }

    return {
      title: file.title || "",
      subtitle: file.workTitle || "",
      hash: file.hash || "",
      workId: file.work && file.work.id ? Number(file.work.id) : 0,
      trackIndex: index,
    }
  }

  function lines() {
    var state = playerState()
    return state && Array.isArray(state.lrcLines) ? state.lrcLines : []
  }

  function currentLineIndex() {
    var state = playerState()
    return state ? Number(state.currentLrcLineIndex) : -1
  }

  function findAudio() {
    var list = Array.from(document.querySelectorAll("audio,video"))

    return (
      list.find(function (el) {
        return !el.paused && !el.ended
      }) ||
      list.find(function (el) {
        return el.readyState > 0
      }) ||
      list[0] ||
      null
    )
  }

  function statePayload() {
    // 元素可能被替换（切换音视频源）, 每次重新找而不是复用缓存
    audio = findAudio()

    var t = track()

    return {
      sourceId: sourceId,
      site: "asmr.one",
      url: location.href,

      currentTime: audio ? Number(audio.currentTime) || 0 : 0,

      duration: audio ? Number(audio.duration) || 0 : 0,

      playing: Boolean(audio && !audio.paused && !audio.ended),

      paused: !audio || audio.paused,

      timestamp: performance.now(),
      at: Date.now(),

      track: t,
      hash: t.hash,
      workId: t.workId,
      trackIndex: t.trackIndex,

      title: document.title,
      hidden: Boolean(document.hidden),

      lyricOffsetSeconds: 0,
      currentLyricIndex: currentLineIndex(),
    }
  }

  function request(path, body) {
    if (!config || !config.url) {
      return Promise.reject(new Error("未配置 Electron Bridge"))
    }

    return new Promise(function (resolve, reject) {
      var done = false

      var timer = setTimeout(function () {
        if (done) return
        done = true
        reject(new Error("Bridge 请求超时"))
      }, 5000)

      function finish(fn, value) {
        if (done) return
        done = true
        clearTimeout(timer)
        fn(value)
      }

      var options = {
        method: body ? "POST" : "GET",
        url: config.url + path,

        headers: {
          Authorization: "Bearer " + (config.secret || ""),

          "Content-Type": "application/json",
        },

        data: body ? JSON.stringify(body) : undefined,

        onload: function (r) {
          try {
            var value = JSON.parse(r.responseText)

            if (r.status >= 200 && r.status < 300) {
              finish(resolve, value)
            } else {
              finish(reject, new Error("Bridge HTTP " + r.status))
            }
          } catch (e) {
            finish(reject, e)
          }
        },

        onerror: function () {
          finish(reject, new Error("Bridge 网络错误"))
        },

        ontimeout: function () {
          finish(reject, new Error("Bridge 请求超时"))
        },
      }

      if (typeof GM_xmlhttpRequest === "function") {
        GM_xmlhttpRequest(options)
      } else {
        fetch(config.url + path, {
          method: options.method,
          headers: options.headers,
          body: options.data,
        })
          .then(function (r) {
            if (!r.ok) {
              throw new Error("Bridge HTTP " + r.status)
            }

            return r.json()
          })
          .then(
            function (value) {
              finish(resolve, value)
            },
            function (e) {
              finish(reject, e)
            },
          )
      }
    })
  }

  function post(path, data) {
    if (!config || !config.url || !sourceId) return Promise.resolve()
    seq += 1
    return request(
      path,
      Object.assign(
        { sourceId: sourceId, epoch: epoch, seq: seq, protocol: PROTOCOL_VERSION },
        data || {},
      ),
    ).catch(function () {})
  }

  /** 卸载阶段的普通请求经常发不出去, closed 用 sendBeacon 发; Beacon 只能发简单请求, secret 走 query */
  function postClosed() {
    if (!config || !config.url || !sourceId) return
    seq += 1
    var body = JSON.stringify({
      sourceId: sourceId,
      epoch: epoch,
      seq: seq,
      protocol: PROTOCOL_VERSION,
      closed: true,
    })
    var sent = false
    try {
      if (navigator.sendBeacon) {
        sent = navigator.sendBeacon(
          config.url + "/source?secret=" + encodeURIComponent(config.secret || ""),
          body,
        )
      }
    } catch (_err) {}
    if (!sent) request("/source", JSON.parse(body)).catch(function () {})
  }

  function pushSource() {
    var t = track()

    post("/source", {
      title: document.title,
      workTitle: t.subtitle,
      hash: t.hash,
      workId: t.workId,
      trackIndex: t.trackIndex,
      playing: Boolean(audio && !audio.paused && !audio.ended),
      hidden: Boolean(document.hidden),
      url: location.href,
      site: "asmr.one",
    })
  }

  function pushState(force) {
    var state = statePayload()

    var signature = JSON.stringify([
      state.currentTime.toFixed(2),
      state.playing,
      state.duration,
      state.track.hash,
      state.track.title,
      state.track.workId,
      state.track.trackIndex,
    ])

    var now = Date.now()
    if (!force && signature === lastState && now - lastStateAt < STATE_REFRESH_MS) {
      return
    }

    lastState = signature
    lastStateAt = now

    post("/state", Object.assign({ kind: "state" }, state))

    if (force) {
      post("/timeSync", Object.assign({ kind: "timeSync" }, state))
    }
  }

  function pushLines(force) {
    var data = lines()
    var t = track()
    var signature = t.hash + "|" + JSON.stringify(data)

    if (!force && signature === lastLines) {
      return
    }

    lastLines = signature
    linesRev += 1

    post("/lines", {
      kind: "lines",
      lines: data,
      linesRev: linesRev,
      hash: t.hash,
      workId: t.workId,
      trackIndex: t.trackIndex,
      currentLineNumber: currentLineIndex(),
    })
  }

  /** 连接建立 / 被索要快照 / 页面回到前台: 无条件重发完整现场 */
  function pushEverything() {
    pushSource()
    pushState(true)
    pushLines(true)
  }

  function result(command, ok, data, error) {
    post("/command-result", {
      type: "commandResult",
      requestId: command.requestId,
      ok: ok,
      data: data === undefined ? null : data,
      error: error || "",
    })
  }

  function commit(name) {
    var s = store()

    if (!s || !s.commit || !s._mutations || !s._mutations[name]) {
      return false
    }

    try {
      s.commit(name)
      return true
    } catch (_err) {
      return false
    }
  }

  function handleCommand(command) {
    try {
      audio = findAudio()

      switch (command.type) {
        case "seek": {
          var seconds = Number(command.seconds)

          if (!audio || !Number.isFinite(seconds)) {
            throw new Error("播放器不存在或时间无效")
          }

          audio.currentTime = Math.max(0, seconds)
          pushState(true)
          result(command, true, null, "")
          break
        }

        case "seekToLine": {
          var index = Number(command.index)
          var line = lines()[index]

          if (!Number.isInteger(index) || !line || !audio) {
            throw new Error("歌词行或播放器不存在")
          }

          audio.currentTime = Math.max(0, Number(line.time) / 1000)

          pushState(true)
          result(command, true, null, "")
          break
        }

        case "toggle":
        case "TOGGLE_PLAYING":
          if (!audio) {
            throw new Error("播放器不存在")
          }

          if (audio.paused) {
            var p = audio.play()

            if (p && p.catch) {
              p.catch(function () {})
            }
          } else {
            audio.pause()
          }

          pushState(true)
          result(command, true, null, "")
          break

        case "play": {
          if (!audio) {
            throw new Error("播放器不存在")
          }

          var playResult = audio.play()

          if (playResult && playResult.catch) {
            playResult.catch(function () {})
          }

          pushState(true)
          result(command, true, null, "")
          break
        }

        case "pause":
          if (!audio) {
            throw new Error("播放器不存在")
          }

          audio.pause()
          pushState(true)
          result(command, true, null, "")
          break

        case "previous":
        case "PREVIOUS_TRACK":
          if (!commit("AudioPlayer/PREVIOUS_TRACK")) {
            throw new Error("上一曲执行失败")
          }

          result(command, true, null, "")
          break

        case "next":
        case "NEXT_TRACK":
          if (!commit("AudioPlayer/NEXT_TRACK")) {
            throw new Error("下一曲执行失败")
          }

          result(command, true, null, "")
          break

        case "requestSnapshot":
          pushEverything()

          result(
            command,
            true,
            {
              state: statePayload(),
              lines: lines(),
            },
            "",
          )
          break

        case "setLyricLines":
          pushLines(true)
          result(command, true, null, "")
          break

        case "windowState":
          // 桌面端窗口开关的通知, 只需确认收到
          result(command, true, null, "")
          break

        case "queryLyrics":
        case "fetchLyrics":
          result(
            command,
            true,
            {
              lrc: getLyricContent(),
              lines: lines(),
            },
            "",
          )
          break

        default:
          throw new Error("未知命令: " + command.type)
      }
    } catch (e) {
      result(command, false, null, e.message || String(e))
    }
  }

  function getLyricContent() {
    var s = store()

    return s && s.getters && s.getters["AudioPlayer/lyricContent"]
      ? String(s.getters["AudioPlayer/lyricContent"])
      : ""
  }

  function closeEventSource() {
    if (eventSource) {
      try {
        eventSource.close()
      } catch (_err) {}

      eventSource = null
    }

    connected = false
  }

  function scheduleReconnect() {
    clearTimeout(reconnectTimer)
    reconnectTimer = setTimeout(connect, 1500)
  }

  function connect() {
    if (!config || !config.url) {
      return
    }

    clearTimeout(reconnectTimer)
    closeEventSource()

    var url =
      config.url +
      "/events?sourceId=" +
      encodeURIComponent(sourceId) +
      "&epoch=" +
      encodeURIComponent(epoch) +
      "&secret=" +
      encodeURIComponent(config.secret || "")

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

  function observeAudio() {
    var next = findAudio()

    if (!next || next === audio) {
      return
    }

    audio = next
    ;[
      "play",
      "playing",
      "pause",
      "waiting",
      "seeked",
      "durationchange",
      "loadedmetadata",
      "emptied",
      "ended",
    ].forEach(function (name) {
      audio.addEventListener(name, function () {
        pushState(true)
      })
    })

    pushState(true)
    pushLines(true)
  }

  function checkTrack() {
    var t = track()

    var signature = JSON.stringify([t.hash, t.title, t.workId, t.trackIndex])

    if (signature === lastTrack) {
      return
    }

    lastTrack = signature
    lastState = ""
    lastLines = ""

    pushSource()
    pushState(true)
    pushLines(true)
  }

  // 等待 ASMR.ONE 的 Vuex 初始化。
  function start() {
    if (!store()) {
      setTimeout(start, 250)
      return
    }

    console.log("[ASMR.ONE Desktop Lyrics] connected")

    observeAudio()
    checkTrack()
    connect()

    // 播放器和歌词会动态变化。
    setInterval(function () {
      observeAudio()
      checkTrack()
      pushState(false)
      pushLines(false)
    }, 250)

    // 心跳。
    setInterval(function () {
      pushSource()
    }, 5000)

    // 播放中的高频时间同步。
    setInterval(function () {
      if (connected && audio && !audio.paused && !audio.ended) {
        post("/timeSync", Object.assign({ kind: "timeSync" }, statePayload()))
      }
    }, 500)

    // 看门狗: 服务端 ping 断了就主动重连, 不等 EventSource 自己发现
    setInterval(function () {
      if (eventSource && Date.now() - lastPingAt > PING_TIMEOUT_MS) {
        connect()
      }
    }, 5000)

    // sourceId 占用锁的心跳, 让复制出来的标签页知道这个 id 有人在用
    setInterval(writeLock, LOCK_BEAT_MS)

    // 后台标签页的定时器被 Chrome 节流, 回到前台时立刻补一次完整现场
    document.addEventListener("visibilitychange", function () {
      writeLock()
      if (connected) pushEverything()
    })
  }

  claimSourceId().then(start)

  window.addEventListener("pagehide", function () {
    clearLock()
    postClosed()
    closeEventSource()
  })
})()
