/*
 * VTuber companion add-on: login, plans and upgrades, chat/game/cook switcher
 * and screen/camera sharing, layered on the stock Open-LLM-VTuber web app.
 *
 * Loaded as a classic script at the top of <head>, so it runs before the app.
 * The server parks the app's module script (type="text/x-companion-app"); this
 * file starts it once the visitor may connect.
 */
(function () {
  "use strict";

  var CFG = window.__COMPANION__ || { auth: false, billing: false, modes: false, plans: [], max_fps: 2 };
  var TOKEN_KEY = "companion.token";
  var WS_CLOSE_UNAUTHORIZED = 4401;
  var MODES = [
    { id: "chat", label: "Chat", icon: "M4 5h16v10H8l-4 4z" },
    { id: "game", label: "Game", icon: "M6 9h12a4 4 0 0 1 0 8c-1.5 0-2.3-1-3-2H9c-.7 1-1.5 2-3 2a4 4 0 0 1 0-8zM8 11v4M6 13h4M16 12h.01M18 14h.01" },
    { id: "cook", label: "Cook", icon: "M6 13h12v3a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4zM4 13h16M9 9c0-2 2-2 2-4M13 9c0-2 2-2 2-4" },
  ];
  var TIER_NAMES = { free: "Free", pro: "Pro", vip: "VIP" };

  // ---------------------------------------------------------------- storage

  function store(key, value) {
    try {
      if (value === undefined) return window.localStorage.getItem(key);
      if (value === null) window.localStorage.removeItem(key);
      else window.localStorage.setItem(key, value);
    } catch (e) {
      /* private mode: token lives for this page only */
    }
    return null;
  }

  var memoryToken = null;
  function getToken() { return memoryToken || store(TOKEN_KEY); }
  function setToken(t) { memoryToken = t; store(TOKEN_KEY, t); }
  function clearToken() { memoryToken = null; store(TOKEN_KEY, null); }

  // Point the app at the server that served this page. The app defaults to
  // ws://127.0.0.1:12393, which is wrong behind a domain or on another port.
  // A custom URL the user typed into the app's settings is kept, unless it is
  // a localhost URL on a public page or an insecure URL on an https page.
  var APP_DEFAULTS = { wsUrl: "ws://127.0.0.1:12393/client-ws", baseUrl: "http://127.0.0.1:12393" };
  function seedServerUrls() {
    var localPage = /^(localhost|127\.0\.0\.1|\[::1\])$/.test(location.hostname);
    var wanted = {
      wsUrl: (location.protocol === "https:" ? "wss://" : "ws://") + location.host + "/client-ws",
      baseUrl: location.origin,
    };
    Object.keys(wanted).forEach(function (key) {
      var current = null;
      try { current = JSON.parse(store(key) || "null"); } catch (e) { current = null; }
      var stale = !current || current === APP_DEFAULTS[key] ||
        (!localPage && /\/\/(127\.0\.0\.1|localhost)([:/]|$)/.test(current)) ||
        (location.protocol === "https:" && /^(ws|http):/.test(current));
      if (stale) store(key, JSON.stringify(wanted[key]));
    });
  }

  // ------------------------------------------------------------- WebSocket

  var state = {
    socket: null,
    mode: CFG.default_mode || "chat",
    account: null,
    sharing: null, // { source, stream, video, timer }
  };

  var NativeWebSocket = window.WebSocket;
  function isSessionUrl(url) {
    try { return new URL(url, location.href).pathname.replace(/\/+$/, "").endsWith("/client-ws"); }
    catch (e) { return false; }
  }
  function withToken(url) {
    var token = getToken();
    if (!token) return url;
    var u = new URL(url, location.href);
    u.searchParams.set("token", token);
    return u.toString();
  }
  function CompanionWebSocket(url, protocols) {
    var session = isSessionUrl(url);
    var target = session ? withToken(url) : url;
    var ws = protocols === undefined ? new NativeWebSocket(target) : new NativeWebSocket(target, protocols);
    if (session) attachSession(ws);
    return ws;
  }
  CompanionWebSocket.prototype = NativeWebSocket.prototype;
  ["CONNECTING", "OPEN", "CLOSING", "CLOSED"].forEach(function (k) { CompanionWebSocket[k] = NativeWebSocket[k]; });
  window.WebSocket = CompanionWebSocket;

  function attachSession(ws) {
    state.socket = ws;
    ws.addEventListener("message", function (event) {
      var msg;
      try { msg = JSON.parse(event.data); } catch (e) { return; }
      if (!msg || typeof msg !== "object") return;
      if (msg.type === "mode-changed" && msg.mode) onModeChanged(msg.mode);
      else if (msg.type === "error" && msg.message) onServerError(String(msg.message));
    });
    ws.addEventListener("close", function (event) {
      if (state.socket === ws) state.socket = null;
      stopSharing();
      if (event.code === WS_CLOSE_UNAUTHORIZED && CFG.auth) {
        clearToken();
        showLogin("Your session has expired. Please sign in again.", true);
      }
    });
  }

  function send(payload) {
    var ws = state.socket;
    if (!ws || ws.readyState !== NativeWebSocket.OPEN) return false;
    ws.send(JSON.stringify(payload));
    return true;
  }

  // ------------------------------------------------------------- app start

  var appStarted = false;
  function startApp() {
    if (appStarted) return;
    appStarted = true;
    var parked = document.querySelectorAll('script[type="text/x-companion-app"]');
    Array.prototype.forEach.call(parked, function (old) {
      var s = document.createElement("script");
      s.type = "module";
      if (old.src) s.src = old.src;
      else s.textContent = old.textContent;
      if (old.crossOrigin !== null) s.crossOrigin = old.crossOrigin || "anonymous";
      old.parentNode.replaceChild(s, old);
    });
  }

  // ------------------------------------------------------------------ API

  function api(path, options) {
    options = options || {};
    var headers = { "Content-Type": "application/json" };
    var token = getToken();
    if (token) headers.Authorization = "Bearer " + token;
    return fetch(path, {
      method: options.method || "GET",
      headers: headers,
      body: options.body ? JSON.stringify(options.body) : undefined,
    }).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (data) {
        if (!res.ok) {
          var detail = data && data.detail;
          if (Array.isArray(detail)) detail = detail.map(function (d) { return d.msg; }).join(". ");
          if (res.status === 429) detail = "Too many attempts. Wait a minute and try again.";
          var err = new Error(detail || "Request failed (" + res.status + ")");
          err.status = res.status;
          throw err;
        }
        return data;
      });
    });
  }

  function refreshAccount() {
    return api("/auth/me").then(function (account) {
      state.account = account;
      render();
      return account;
    });
  }

  // -------------------------------------------------------------- helpers

  function el(tag, attrs, children) {
    var node = document.createElement(tag);
    attrs = attrs || {};
    Object.keys(attrs).forEach(function (k) {
      var v = attrs[k];
      if (v === null || v === undefined || v === false) return;
      if (k === "class") node.className = v;
      else if (k === "text") node.textContent = v;
      else if (k.slice(0, 2) === "on") node.addEventListener(k.slice(2), v);
      else node.setAttribute(k, v === true ? "" : v);
    });
    (children || []).forEach(function (c) {
      if (c === null || c === undefined || c === false) return;
      node.appendChild(typeof c === "string" ? document.createTextNode(c) : c);
    });
    return node;
  }

  var SVG_NS = "http://www.w3.org/2000/svg";
  function icon(path, size) {
    var svg = document.createElementNS(SVG_NS, "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("width", size || 16);
    svg.setAttribute("height", size || 16);
    svg.setAttribute("aria-hidden", "true");
    var p = document.createElementNS(SVG_NS, "path");
    p.setAttribute("d", path);
    svg.appendChild(p);
    return svg;
  }
  var ICON_LOCK = "M7 11V8a5 5 0 0 1 10 0v3M5 11h14v9H5z";
  var ICON_SCREEN = "M3 5h18v11H3zM8 20h8M12 16v4";
  var ICON_CAMERA = "M3 8h4l2-3h6l2 3h4v11H3zM12 17a4 4 0 1 0 0-8 4 4 0 0 0 0 8z";
  var ICON_STOP = "M7 7h10v10H7z";
  var ICON_CLOSE = "M6 6l12 12M18 6L6 18";

  function tierName(t) { return TIER_NAMES[t] || t; }
  function modeAllowed(mode) {
    if (!CFG.auth) return true;
    return !!(state.account && state.account.modes.indexOf(mode) >= 0);
  }
  function minutes(seconds) { return Math.floor(seconds / 60); }

  // ------------------------------------------------------------------- UI

  var host, root, bar, toastBox, modal;

  function mountUi() {
    if (host) return;
    host = el("div", { id: "companion-root" });
    root = host.attachShadow({ mode: "open" });
    root.appendChild(el("link", { rel: "stylesheet", href: "/companion/companion.css" }));
    bar = el("div", { class: "bar", role: "toolbar", "aria-label": "Companion controls" });
    toastBox = el("div", { class: "toasts", "aria-live": "polite" });
    root.appendChild(bar);
    root.appendChild(toastBox);
    document.body.appendChild(host);
  }

  function render() {
    if (!bar) return;
    bar.textContent = "";
    if (CFG.modes) {
      var group = el("div", { class: "modes", role: "radiogroup", "aria-label": "Mode" });
      MODES.forEach(function (m) {
        var allowed = modeAllowed(m.id);
        var active = state.mode === m.id;
        group.appendChild(el("button", {
          class: "mode" + (active ? " active" : "") + (allowed ? "" : " locked"),
          role: "radio",
          "aria-checked": active ? "true" : "false",
          title: allowed ? m.label + " mode" : m.label + " mode needs Pro or VIP",
          onclick: function () { chooseMode(m.id); },
        }, [icon(allowed ? m.icon : ICON_LOCK), el("span", { text: m.label })]));
      });
      bar.appendChild(group);
    }

    if (CFG.modes && (state.mode === "game" || state.mode === "cook")) {
      var share = el("div", { class: "share" });
      if (state.sharing) {
        share.appendChild(el("button", {
          class: "pill live",
          title: "Stop sharing",
          onclick: stopSharing,
        }, [el("span", { class: "dot" }), el("span", { text: state.sharing.source === "screen" ? "Sharing screen" : "Camera on" }), icon(ICON_STOP, 14)]));
      } else {
        var preferScreen = state.mode === "game";
        share.appendChild(el("button", {
          class: "pill" + (preferScreen ? " primary" : ""),
          title: "Let the avatar see your screen",
          onclick: function () { startSharing("screen"); },
        }, [icon(ICON_SCREEN, 15), el("span", { text: "Screen" })]));
        share.appendChild(el("button", {
          class: "pill" + (preferScreen ? "" : " primary"),
          title: "Let the avatar see through your camera",
          onclick: function () { startSharing("camera"); },
        }, [icon(ICON_CAMERA, 15), el("span", { text: "Camera" })]));
      }
      bar.appendChild(share);
    }

    if (CFG.auth && state.account) {
      bar.appendChild(el("button", {
        class: "pill account",
        title: "Account and plan",
        onclick: openAccount,
      }, [el("span", { class: "tier tier-" + state.account.tier, text: tierName(state.account.tier) }), el("span", { class: "email", text: state.account.email })]));
    }
    bar.hidden = !bar.childNodes.length;
  }

  function toast(text, opts) {
    opts = opts || {};
    if (!toastBox) return;
    var actions = [];
    if (opts.action) {
      actions.push(el("button", { class: "link", text: opts.action.label, onclick: function () { dismiss(); opts.action.run(); } }));
    }
    var node = el("div", { class: "toast" + (opts.kind ? " " + opts.kind : ""), role: "status" }, [
      el("span", { text: text }),
    ].concat(actions).concat([
      el("button", { class: "icon", "aria-label": "Dismiss", onclick: function () { dismiss(); } }, [icon(ICON_CLOSE, 14)]),
    ]));
    function dismiss() { if (node.parentNode) node.parentNode.removeChild(node); }
    toastBox.appendChild(node);
    while (toastBox.childNodes.length > 3) toastBox.removeChild(toastBox.firstChild);
    setTimeout(dismiss, opts.sticky ? 20000 : 7000);
  }

  // --------------------------------------------------------------- modals

  function closeModal() {
    if (modal && modal.parentNode) modal.parentNode.removeChild(modal);
    modal = null;
  }

  function openModal(content, opts) {
    opts = opts || {};
    mountUi();
    closeModal();
    var card = el("div", { class: "card", role: "dialog", "aria-modal": "true" }, [content]);
    if (!opts.blocking) {
      card.insertBefore(el("button", { class: "icon close", "aria-label": "Close", onclick: closeModal }, [icon(ICON_CLOSE, 16)]), card.firstChild);
    }
    modal = el("div", { class: "backdrop" + (opts.blocking ? " blocking" : "") , onclick: function (e) {
      if (!opts.blocking && e.target === modal) closeModal();
    } }, [card]);
    root.appendChild(modal);
    var first = card.querySelector("input, button:not(.close)");
    if (first) first.focus();
  }

  function showLogin(notice, reloadAfter) {
    var signup = false;
    var form, title, submit, toggleText, toggle, error, email, password;

    function sync() {
      title.textContent = signup ? "Create your account" : "Welcome back";
      submit.textContent = signup ? "Create account" : "Sign in";
      toggleText.textContent = signup ? "Already have an account?" : "New here?";
      toggle.textContent = signup ? "Sign in" : "Create an account";
      password.setAttribute("autocomplete", signup ? "new-password" : "current-password");
      error.textContent = "";
    }

    email = el("input", { type: "email", name: "email", autocomplete: "email", required: true, placeholder: "you@example.com" });
    password = el("input", { type: "password", name: "password", required: true, minlength: "8", placeholder: "At least 8 characters" });
    error = el("p", { class: "error", role: "alert" });
    title = el("h2");
    submit = el("button", { class: "btn primary wide", type: "submit" });
    toggleText = el("span");
    toggle = el("button", { class: "link", type: "button", onclick: function () { signup = !signup; sync(); } });

    form = el("form", { class: "login", onsubmit: function (e) {
      e.preventDefault();
      submit.disabled = true;
      error.textContent = "";
      api(signup ? "/auth/signup" : "/auth/login", { method: "POST", body: { email: email.value, password: password.value } })
        .then(function (data) {
          setToken(data.token);
          state.account = data.account;
          if (reloadAfter) { location.reload(); return; }
          closeModal();
          render();
          startApp();
        })
        .catch(function (err) { error.textContent = err.message; })
        .then(function () { submit.disabled = false; });
    } }, [
      el("div", { class: "brand" }, [el("span", { class: "orb" }), el("span", { text: "Your AI companion" })]),
      title,
      notice ? el("p", { class: "notice", text: notice }) : null,
      el("label", {}, [el("span", { text: "Email" }), email]),
      el("label", {}, [el("span", { text: "Password" }), password]),
      error,
      submit,
      el("p", { class: "muted center" }, [toggleText, " ", toggle]),
    ]);
    sync();
    openModal(form, { blocking: true });
  }

  function usageRow(label, used, limit, unit) {
    var unlimited = limit === null || limit === undefined;
    var pct = unlimited || !limit ? 0 : Math.min(100, (used / limit) * 100);
    var text = unlimited ? "Unlimited" : limit === 0 ? "Not included" : used + " / " + limit + " " + unit;
    return el("div", { class: "usage" }, [
      el("div", { class: "usage-head" }, [el("span", { text: label }), el("span", { class: "muted", text: text })]),
      unlimited || limit === 0 ? null : el("div", { class: "meter" + (pct >= 90 ? " hot" : "") }, [el("span", { style: "width:" + pct + "%" })]),
    ]);
  }

  function planFeatures(plan) {
    var list = [];
    list.push(plan.modes.length === 3 ? "Chat, game and cook modes" : "Chat mode");
    list.push(plan.voice_seconds_per_day === null ? "Unlimited voice" : minutes(plan.voice_seconds_per_day) + " voice minutes a day");
    if (plan.vision_calls_per_day) list.push(plan.vision_calls_per_day.toLocaleString() + " screen/camera looks a day");
    if (plan.tier === "vip") list.push("First access to autoplay, custom voice and memory");
    return list;
  }

  function checkout(tier, button) {
    button.disabled = true;
    api("/billing/checkout", { method: "POST", body: { tier: tier } })
      .then(function (data) { location.href = data.url; })
      .catch(function (err) {
        button.disabled = false;
        if (err.status === 409) return portal(button);
        toast(err.message, { kind: "bad" });
      });
  }

  function portal(button) {
    if (button) button.disabled = true;
    api("/billing/portal", { method: "POST" })
      .then(function (data) { location.href = data.url; })
      .catch(function (err) { if (button) button.disabled = false; toast(err.message, { kind: "bad" }); });
  }

  function openAccount() {
    var acct = state.account;
    if (!acct) return;
    var usage = acct.usage_today || { voice_seconds: 0, vision_calls: 0 };
    var paid = acct.tier !== "free";

    var plans = el("div", { class: "plans" }, CFG.plans.map(function (plan) {
      var current = plan.tier === acct.tier;
      var action = null;
      if (current) {
        action = el("span", { class: "badge", text: "Current plan" });
      } else if (CFG.billing && plan.tier !== "free") {
        action = el("button", { class: "btn" + (plan.tier === "pro" && !paid ? " primary" : ""), text: paid ? "Switch" : "Upgrade" });
        action.addEventListener("click", function () { paid ? portal(action) : checkout(plan.tier, action); });
      }
      return el("div", { class: "plan" + (current ? " current" : "") + (plan.tier === "pro" ? " featured" : "") }, [
        el("div", { class: "plan-head" }, [el("h3", { text: tierName(plan.tier) }), el("span", { class: "price", text: plan.price })]),
        el("ul", {}, planFeatures(plan).map(function (f) { return el("li", { text: f }); })),
        action,
      ]);
    }));

    var body = el("div", { class: "account-panel" }, [
      el("h2", { text: "Your plan" }),
      el("p", { class: "muted" }, [acct.email, " · ", el("strong", { text: tierName(acct.tier) }), acct.subscription_status && paid ? " (" + acct.subscription_status + ")" : ""]),
      el("h4", { text: "Today" }),
      usageRow("Voice", minutes(usage.voice_seconds), acct.voice_seconds_per_day === null ? null : minutes(acct.voice_seconds_per_day), "min"),
      usageRow("Screen and camera", usage.vision_calls, acct.vision_calls_per_day, "looks"),
      el("p", { class: "muted small", text: "Resets at midnight UTC." }),
      plans,
      CFG.billing ? null : el("p", { class: "muted small", text: "Upgrades are not available on this server yet." }),
      el("div", { class: "row" }, [
        paid && CFG.billing ? el("button", { class: "btn", text: "Manage billing", onclick: function (e) { portal(e.currentTarget); } }) : null,
        el("button", { class: "btn ghost", text: "Sign out", onclick: signOut }),
      ]),
    ]);
    openModal(body);
  }

  function signOut() {
    clearToken();
    location.reload();
  }

  // ------------------------------------------------------- modes and errors

  function chooseMode(mode) {
    if (mode === state.mode) return;
    if (!modeAllowed(mode)) {
      toast(MODES.filter(function (m) { return m.id === mode; })[0].label + " mode is part of Pro and VIP.", {
        action: { label: "See plans", run: openAccount },
      });
      return;
    }
    if (!send({ type: "set-mode", mode: mode })) toast("Not connected yet. Try again in a moment.");
  }

  function onModeChanged(mode) {
    state.mode = mode;
    if (mode !== "game" && mode !== "cook") stopSharing();
    render();
  }

  var UPGRADE_HINT = /upgrade|pro or vip|voice minutes|allowance/i;
  function onServerError(message) {
    if (!UPGRADE_HINT.test(message)) return; // the app shows other errors itself
    if (CFG.auth) {
      toast(message, { kind: "warn", sticky: true, action: { label: "See plans", run: function () { refreshAccount().then(openAccount); } } });
      refreshAccount().catch(function () {});
    }
  }

  // ------------------------------------------------- screen / camera frames

  var THUMB_W = 32, THUMB_H = 18, FRAME_MAX_W = 960, KEEPALIVE_MS = 4000;

  function startSharing(source) {
    if (state.sharing) stopSharing();
    var media = navigator.mediaDevices;
    if (!media || (source === "screen" && !media.getDisplayMedia) || (source === "camera" && !media.getUserMedia)) {
      toast(window.isSecureContext ? "This browser can't share its " + source + "." : "Sharing needs a secure (https) page.", { kind: "bad" });
      return;
    }
    var request = source === "screen"
      ? media.getDisplayMedia({ video: { frameRate: 5 }, audio: false })
      : media.getUserMedia({ video: { facingMode: "environment", width: { ideal: 1280 } }, audio: false });
    request.then(function (stream) {
      var video = document.createElement("video");
      video.muted = true;
      video.playsInline = true;
      video.srcObject = stream;
      var share = {
        source: source, stream: stream, video: video, timer: null,
        frame: document.createElement("canvas"), thumb: document.createElement("canvas"),
        lastThumb: null, lastSentAt: 0,
      };
      share.thumb.width = THUMB_W;
      share.thumb.height = THUMB_H;
      stream.getVideoTracks().forEach(function (track) { track.addEventListener("ended", stopSharing); });
      state.sharing = share;
      return video.play().then(function () {
        var fps = Math.max(0.2, Math.min(Number(CFG.max_fps) || 1, 2));
        share.timer = setInterval(function () { sendFrame(share); }, 1000 / fps);
        sendFrame(share);
        render();
      });
    }).catch(function (err) {
      stopSharing();
      if (err && err.name === "NotAllowedError") toast("Sharing was blocked. Allow it in the browser prompt to let the avatar see.");
      else toast("Couldn't start sharing: " + (err && err.message ? err.message : err), { kind: "bad" });
    });
  }

  function sendFrame(share) {
    var video = share.video;
    if (state.sharing !== share || !video.videoWidth) return;
    var tctx = share.thumb.getContext("2d", { willReadFrequently: true });
    tctx.drawImage(video, 0, 0, THUMB_W, THUMB_H);
    var px = tctx.getImageData(0, 0, THUMB_W, THUMB_H).data;
    var thumb = new Array(THUMB_W * THUMB_H);
    for (var i = 0, j = 0; i < px.length; i += 4, j++) {
      thumb[j] = Math.round(0.299 * px[i] + 0.587 * px[i + 1] + 0.114 * px[i + 2]);
    }
    // Skip unchanged frames, but keep one fresh frame on the server at all times.
    var now = Date.now();
    if (share.lastThumb && now - share.lastSentAt < KEEPALIVE_MS) {
      var diff = 0;
      for (var k = 0; k < thumb.length; k++) diff += Math.abs(thumb[k] - share.lastThumb[k]);
      if (diff / thumb.length / 255 < 0.01) return;
    }
    var scale = Math.min(1, FRAME_MAX_W / video.videoWidth);
    share.frame.width = Math.round(video.videoWidth * scale);
    share.frame.height = Math.round(video.videoHeight * scale);
    share.frame.getContext("2d").drawImage(video, 0, 0, share.frame.width, share.frame.height);
    var image = share.frame.toDataURL("image/jpeg", 0.6);
    if (send({ type: "vision-frame", image: image, thumb: thumb, source: share.source })) {
      share.lastThumb = thumb;
      share.lastSentAt = now;
    }
  }

  function stopSharing() {
    var share = state.sharing;
    if (!share) return;
    state.sharing = null;
    clearInterval(share.timer);
    share.stream.getTracks().forEach(function (t) { t.stop(); });
    share.video.srcObject = null;
    render();
  }

  // ------------------------------------------------------------- checkout

  function handleCheckoutReturn() {
    var params = new URLSearchParams(location.search);
    var result = params.get("checkout");
    if (!result) return;
    params.delete("checkout");
    var qs = params.toString();
    history.replaceState(null, "", location.pathname + (qs ? "?" + qs : "") + location.hash);
    if (result === "cancelled") {
      toast("Checkout cancelled. You haven't been charged.");
      return;
    }
    if (result !== "success") return;
    toast("Payment received. Unlocking your plan…", { kind: "good" });
    var tries = 0;
    (function poll() {
      refreshAccount().then(function (acct) {
        if (acct.tier !== "free") {
          toast("You're on " + tierName(acct.tier) + ". Game and cook modes are unlocked.", { kind: "good" });
        } else if (++tries < 15) {
          setTimeout(poll, 2000);
        } else {
          toast("Your payment went through, but the plan hasn't updated yet. Reload in a minute.", { kind: "warn", sticky: true });
        }
      }).catch(function () {});
    })();
  }

  // ----------------------------------------------------------------- boot

  seedServerUrls();

  function boot() {
    mountUi();
    render();
    if (!CFG.auth) {
      startApp();
      return;
    }
    if (!getToken()) {
      showLogin(null, false);
      return;
    }
    refreshAccount().then(function () {
      startApp();
      handleCheckoutReturn();
    }).catch(function (err) {
      if (err.status === 401) {
        clearToken();
        showLogin("Please sign in again.", false);
      } else {
        // Server hiccup: let the app start; the socket enforces access anyway.
        startApp();
        toast("Couldn't load your account: " + err.message, { kind: "bad" });
      }
    });
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot);
  else boot();

  window.Companion = { state: state, startSharing: startSharing, stopSharing: stopSharing, openAccount: openAccount };
})();
