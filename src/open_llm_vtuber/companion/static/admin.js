/* Admin dashboard. All data comes from /admin/api, which checks ADMIN_EMAILS on
 * every request. User-supplied text is only ever set with textContent. */
(function () {
  "use strict";

  var TOKEN_KEY = "companion.token"; // shared with the main app (same origin)
  var REFRESH_MS = 15000;
  var PAGE = 25;
  var TIERS = { free: "Free", pro: "Pro", vip: "VIP" };

  var $ = function (sel) { return document.querySelector(sel); };
  var state = { tab: "overview", q: "", tier: "", offset: 0, timer: null, loading: false };

  // ------------------------------------------------------------ utilities

  function token(v) {
    try {
      if (v === undefined) return localStorage.getItem(TOKEN_KEY);
      if (v === null) localStorage.removeItem(TOKEN_KEY); else localStorage.setItem(TOKEN_KEY, v);
    } catch (e) { /* storage blocked */ }
    return null;
  }

  function api(path, opts) {
    opts = opts || {};
    var headers = { "Content-Type": "application/json" };
    var t = token();
    if (t) headers.Authorization = "Bearer " + t;
    return fetch(path, { method: opts.method || "GET", headers: headers, body: opts.body ? JSON.stringify(opts.body) : undefined })
      .then(function (res) {
        return res.json().catch(function () { return {}; }).then(function (data) {
          if (!res.ok) {
            var err = new Error((data && typeof data.detail === "string" && data.detail) || "Request failed (" + res.status + ")");
            err.status = res.status;
            throw err;
          }
          return data;
        });
      });
  }

  function h(tag, attrs, kids) {
    var n = document.createElement(tag);
    if (attrs) Object.keys(attrs).forEach(function (k) {
      var v = attrs[k];
      if (v == null || v === false) return;
      if (k === "class") n.className = v;
      else if (k === "text") n.textContent = v;
      else if (k.slice(0, 2) === "on") n.addEventListener(k.slice(2), v);
      else n.setAttribute(k, v === true ? "" : v);
    });
    (kids || []).forEach(function (c) {
      if (c == null || c === false) return;
      n.appendChild(typeof c === "string" || typeof c === "number" ? document.createTextNode(String(c)) : c);
    });
    return n;
  }

  function fill(tbody, rows, cols, emptyText) {
    tbody.textContent = "";
    if (!rows.length) {
      tbody.appendChild(h("tr", null, [h("td", { class: "empty", colspan: cols, text: emptyText })]));
      return;
    }
    rows.forEach(function (r) { tbody.appendChild(r); });
  }

  var nf = new Intl.NumberFormat();
  var money = new Intl.NumberFormat(undefined, { style: "currency", currency: "USD", maximumFractionDigits: 0 });
  function n(v) { return nf.format(v || 0); }
  function mins(s) { return Math.round((s || 0) / 60); }
  function ago(ts) {
    var s = Math.max(0, Date.now() / 1000 - ts);
    if (s < 60) return "just now";
    if (s < 3600) return Math.floor(s / 60) + "m ago";
    if (s < 86400) return Math.floor(s / 3600) + "h ago";
    return Math.floor(s / 86400) + "d ago";
  }
  function duration(s) {
    if (s < 60) return s + "s";
    if (s < 3600) return Math.floor(s / 60) + "m";
    return Math.floor(s / 3600) + "h " + Math.floor((s % 3600) / 60) + "m";
  }
  function date(ts) { return new Date(ts * 1000).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" }); }
  function dayLabel(iso, withWeekday) {
    var d = new Date(iso + "T00:00:00Z");
    return d.toLocaleDateString(undefined, withWeekday ? { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" } : { day: "numeric", month: "short", timeZone: "UTC" });
  }
  function tierTag(tier) { return h("span", { class: "tag tier tier-" + tier, text: TIERS[tier] || tier }); }

  function toast(text, bad) {
    var t = h("div", { class: "toast" + (bad ? " bad" : ""), role: "status", text: text });
    document.body.appendChild(t);
    setTimeout(function () { t.remove(); }, 4500);
  }

  function act(button, promise, done) {
    button.disabled = true;
    return promise.then(function (r) { if (done) done(r); return r; })
      .catch(function (e) { toast(e.message, true); })
      .then(function () { button.disabled = false; });
  }

  // ---------------------------------------------------------------- charts

  var SVG = "http://www.w3.org/2000/svg";
  function s(tag, attrs) {
    var el = document.createElementNS(SVG, tag);
    Object.keys(attrs || {}).forEach(function (k) { el.setAttribute(k, attrs[k]); });
    return el;
  }

  function niceMax(v) {
    if (v <= 4) return 4;
    var p = Math.pow(10, Math.floor(Math.log10(v)));
    var steps = [1, 2, 2.5, 5, 10];
    for (var i = 0; i < steps.length; i++) if (steps[i] * p >= v) return steps[i] * p;
    return 10 * p;
  }

  // One series per chart (no legend; the title names it). Thin bars with a
  // 4px rounded top on the baseline, 2px gaps, recessive grid, hover tooltip.
  function barChart(card, opts) {
    var data = opts.data;
    var total = data.reduce(function (a, d) { return a + d.value; }, 0);
    card.textContent = "";
    card.appendChild(h("div", { class: "section-head" }, [
      h("h2", { text: opts.title }),
      h("span", { class: "total num", text: opts.totalLabel(total) }),
    ]));
    var holder = h("div", { style: "position:relative" });
    card.appendChild(holder);
    var tip = h("div", { class: "tip", hidden: true });

    var W = Math.max(260, holder.clientWidth || card.clientWidth - 36), H = 170;
    var padL = 34, padB = 22, padT = 8, padR = 4;
    var plotW = W - padL - padR, plotH = H - padB - padT;
    var max = niceMax(Math.max.apply(null, data.map(function (d) { return d.value; })));
    var svg = s("svg", { viewBox: "0 0 " + W + " " + H, role: "img", "aria-label": opts.title + ": " + opts.totalLabel(total) });
    svg.style.height = H + "px";

    [0, 0.5, 1].forEach(function (f) {
      var y = padT + plotH * (1 - f);
      svg.appendChild(s("line", { class: "gridline", x1: padL, x2: W - padR, y1: y, y2: y }));
      var lbl = s("text", { class: "axis", x: padL - 8, y: y + 4, "text-anchor": "end" });
      lbl.textContent = n(max * f);
      svg.appendChild(lbl);
    });

    var slot = plotW / data.length;
    var barW = Math.max(2, Math.min(28, slot - 2));
    data.forEach(function (d, i) {
      var x = padL + i * slot + (slot - barW) / 2;
      var bh = d.value > 0 ? Math.max(3, (d.value / max) * plotH) : 0;
      var y = padT + plotH - bh;
      var g = s("g", { class: "col" });
      var hit = s("rect", { class: "hit", x: padL + i * slot, y: padT, width: slot, height: plotH });
      g.appendChild(hit);
      if (bh > 0) {
        var r = Math.min(4, barW / 2, bh);
        var path = "M" + x + "," + (padT + plotH) + "V" + (y + r) + "Q" + x + "," + y + " " + (x + r) + "," + y +
          "H" + (x + barW - r) + "Q" + (x + barW) + "," + y + " " + (x + barW) + "," + (y + r) + "V" + (padT + plotH) + "Z";
        g.appendChild(s("path", { class: "bar", d: path }));
      }
      g.addEventListener("mouseenter", function () {
        tip.textContent = "";
        tip.appendChild(document.createTextNode(dayLabel(d.day, true) + " · "));
        tip.appendChild(h("b", { text: opts.valueLabel(d.value) }));
        tip.hidden = false;
        var scale = holder.clientWidth / W;
        tip.style.left = Math.min(Math.max((x + barW / 2) * scale, 60), holder.clientWidth - 60) + "px";
        tip.style.top = (y * scale) + "px";
      });
      g.addEventListener("mouseleave", function () { tip.hidden = true; });
      svg.appendChild(g);
    });

    [0, Math.floor((data.length - 1) / 2), data.length - 1].forEach(function (i, k) {
      var t = s("text", { class: "axis", x: padL + i * slot + slot / 2, y: H - 4, "text-anchor": k === 0 ? "start" : k === 2 ? "end" : "middle" });
      if (k === 0) t.setAttribute("x", padL);
      if (k === 2) t.setAttribute("x", W - padR);
      t.textContent = i === data.length - 1 ? "Today" : dayLabel(data[i].day);
      svg.appendChild(t);
    });
    holder.appendChild(svg);
    holder.appendChild(tip);
  }

  // -------------------------------------------------------------- overview

  var lastOverview = null;
  function kpi(label, value, sub) {
    return h("div", { class: "card kpi" }, [h("span", { class: "label", text: label }), h("span", { class: "value", text: value }), sub ? h("span", { class: "sub", text: sub }) : null]);
  }

  function renderOverview(o) {
    lastOverview = o;
    var pro = o.plans.pro, vip = o.plans.vip;
    var paying = pro.paying + vip.paying;
    var comped = pro.comped + vip.comped;
    var kpis = $("#kpis");
    kpis.textContent = "";
    kpis.appendChild(kpi("Monthly revenue (est.)", money.format(o.mrr_usd), "From active Stripe subscriptions"));
    kpis.appendChild(kpi("Paying users", n(paying), n(pro.paying) + " Pro · " + n(vip.paying) + " VIP" + (comped ? " · " + n(comped) + " comped" : "")));
    kpis.appendChild(kpi("Total users", n(o.users.total), "+" + n(o.signups.last_7d) + " this week" + (o.users.disabled ? " · " + n(o.users.disabled) + " disabled" : "")));
    kpis.appendChild(kpi("Live now", n(o.live.sessions), o.live.sessions ? n(o.live.modes.chat) + " chat · " + n(o.live.modes.game) + " game · " + n(o.live.modes.cook) + " cook" : "No one connected"));
    kpis.appendChild(kpi("Voice today", n(Math.round(o.today.voice_minutes)) + " min", n(o.today.active_users) + " active users"));
    kpis.appendChild(kpi("Vision today", n(o.today.vision_calls), "Screen and camera looks"));
    drawCharts();
  }

  function drawCharts() {
    var o = lastOverview;
    if (!o || state.tab !== "overview") return;
    barChart($("#chart-signups"), {
      title: "Signups, last 30 days",
      data: o.signups.series.map(function (d) { return { day: d.day, value: d.count }; }),
      totalLabel: function (t) { return n(t) + " total"; },
      valueLabel: function (v) { return n(v) + (v === 1 ? " signup" : " signups"); },
    });
    barChart($("#chart-voice"), {
      title: "Voice minutes, last 14 days",
      data: o.usage_series.map(function (d) { return { day: d.day, value: d.voice_minutes }; }),
      totalLabel: function (t) { return n(Math.round(t)) + " min total"; },
      valueLabel: function (v) { return n(v) + " min"; },
    });
    barChart($("#chart-vision"), {
      title: "Vision calls, last 14 days",
      data: o.usage_series.map(function (d) { return { day: d.day, value: d.vision_calls }; }),
      totalLabel: function (t) { return n(t) + " total"; },
      valueLabel: function (v) { return n(v) + (v === 1 ? " call" : " calls"); },
    });
  }

  function renderSessions(list) {
    $("#sessions-note").textContent = list.length ? list.length + " connected" : "";
    fill($("#sessions"), list.map(function (sess) {
      var activity = [];
      if (sess.speaking) activity.push(h("span", { class: "tag good", text: "Talking" }));
      if (sess.sharing) activity.push(h("span", { class: "tag info", text: sess.sharing === "screen" ? "Sharing screen" : "Camera on" }));
      if (sess.timers) activity.push(h("span", { class: "tag", text: sess.timers + (sess.timers === 1 ? " timer" : " timers") }));
      var btn = h("button", { class: "btn danger", text: "Disconnect" });
      btn.addEventListener("click", function () {
        if (!confirm("Disconnect " + (sess.email || "this guest") + "? They can reconnect unless you disable the account.")) return;
        act(btn, api("/admin/api/sessions/" + encodeURIComponent(sess.id) + "/disconnect", { method: "POST" }), function () {
          toast("Disconnected"); refresh();
        });
      });
      return h("tr", null, [
        h("td", { class: "email", text: sess.email || "Guest" }),
        h("td", null, [sess.tier ? tierTag(sess.tier) : h("span", { class: "muted", text: "—" })]),
        h("td", { text: sess.mode ? sess.mode[0].toUpperCase() + sess.mode.slice(1) : "—" }),
        h("td", null, activity.length ? activity.map(function (a, i) { if (i === 0) a.style.marginLeft = "0"; return a; }) : [h("span", { class: "muted", text: "Idle" })]),
        h("td", { class: "num", text: duration(sess.connected_for_s) }),
        h("td", null, [h("div", { class: "actions" }, [btn])]),
      ]);
    }), 6, "No one is connected right now.");
  }

  // ----------------------------------------------------------------- users

  function usageCell(used, limit, unit) {
    if (limit === 0) return h("span", { class: "muted", text: "—" });
    var text = n(used) + (limit == null ? " " + unit : " / " + n(limit) + " " + unit);
    var kids = [h("span", { class: "num", text: text })];
    if (limit) {
      var pct = Math.min(100, (used / limit) * 100);
      kids.push(h("span", { class: "meter" + (pct >= 90 ? " hot" : "") }, [h("span", { style: "width:" + pct + "%" })]));
    }
    return h("div", null, kids);
  }

  function userRow(u) {
    var tr = h("tr");
    function paint(user) {
      tr.textContent = "";
      var emailCell = h("td", null, [h("span", { class: "email", text: user.email })]);
      if (user.admin) emailCell.appendChild(h("span", { class: "tag info", text: "Admin" }));
      if (user.disabled) emailCell.appendChild(h("span", { class: "tag bad", text: "Disabled" }));

      var planCell = h("td", null, [tierTag(user.tier)]);
      if (user.paying) planCell.appendChild(h("span", { class: "tag good", text: "Stripe" }));
      else if (user.subscription_status === "comped") planCell.appendChild(h("span", { class: "tag warn", text: "Comped" }));
      else if (user.subscription_status && user.tier === "free") planCell.appendChild(h("span", { class: "tag", text: user.subscription_status }));

      var plan = h("select", { class: "btn", "aria-label": "Plan for " + user.email, title: user.paying ? "Pays through Stripe: change the plan in Stripe" : "Give this user a plan without payment" },
        Object.keys(TIERS).map(function (t) {
          var label = t === user.tier ? TIERS[t] + (user.paying ? " (Stripe)" : "") : t === "free" ? "Move to Free" : "Give " + TIERS[t];
          return h("option", { value: t, text: label, selected: t === user.tier });
        }));
      plan.disabled = user.paying;
      plan.addEventListener("change", function () {
        var tier = plan.value;
        if (tier !== "free" && !confirm("Give " + user.email + " the " + TIERS[tier] + " plan for free?")) { plan.value = user.tier; return; }
        act(plan, api("/admin/api/users/" + user.id + "/plan", { method: "POST", body: { tier: tier } }), function (updated) {
          keepWeek(updated, user); paint(updated); toast("Plan updated");
        }).then(function () { plan.disabled = user.paying; });
      });

      var reset = h("button", { class: "btn", text: "Reset today", title: "Give back today's voice minutes and vision calls" });
      reset.disabled = !user.voice_seconds_today && !user.vision_calls_today;
      reset.addEventListener("click", function () {
        act(reset, api("/admin/api/users/" + user.id + "/reset-usage", { method: "POST" }), function (updated) {
          keepWeek(updated, user); paint(updated); toast("Today's usage reset");
        });
      });

      var toggle = h("button", { class: "btn" + (user.disabled ? "" : " danger"), text: user.disabled ? "Enable" : "Disable" });
      toggle.addEventListener("click", function () {
        if (!user.disabled && !confirm("Disable " + user.email + "? They are signed out now and can't sign in until you enable the account.")) return;
        act(toggle, api("/admin/api/users/" + user.id + "/disabled", { method: "POST", body: { disabled: !user.disabled } }), function (updated) {
          keepWeek(updated, user); paint(updated); toast(updated.disabled ? "Account disabled" : "Account enabled");
        });
      });

      tr.appendChild(emailCell);
      tr.appendChild(planCell);
      tr.appendChild(h("td", { class: "muted", text: date(user.created_at) }));
      tr.appendChild(h("td", null, [
        usageCell(mins(user.voice_seconds_today), user.voice_limit_s == null ? null : mins(user.voice_limit_s), "min"),
        user.vision_limit ? usageCell(user.vision_calls_today, user.vision_limit, "looks") : null,
      ]));
      tr.appendChild(h("td", { class: "num muted", text: n(mins(user.voice_seconds_7d)) + " min · " + n(user.vision_calls_7d) + " looks" }));
      tr.appendChild(h("td", null, [h("div", { class: "actions" }, [plan, reset, toggle])]));
    }
    paint(u);
    return tr;
  }
  function keepWeek(updated, old) {
    updated.voice_seconds_7d = old.voice_seconds_7d;
    updated.vision_calls_7d = old.vision_calls_7d;
  }

  function loadUsers() {
    var qs = "?limit=" + PAGE + "&offset=" + state.offset + (state.q ? "&q=" + encodeURIComponent(state.q) : "") + (state.tier ? "&tier=" + state.tier : "");
    return api("/admin/api/users" + qs).then(function (r) {
      fill($("#users"), r.users.map(userRow), 6, state.q || state.tier ? "No users match." : "No users yet.");
      var end = Math.min(state.offset + PAGE, r.total);
      $("#user-count").textContent = r.total ? (state.offset + 1) + "–" + end + " of " + n(r.total) : "";
      $("#prev").disabled = state.offset === 0;
      $("#next").disabled = end >= r.total;
    });
  }

  // ---------------------------------------------------------- stream / log

  var STATUS_TAG = { spoken: "good", speaking: "good", queued: "info", dropped: "warn", failed: "bad", "no streamer online": "warn" };
  function loadStream() {
    return api("/admin/api/stream-events").then(function (r) {
      $("#queue-note").textContent = r.queued ? r.queued + " waiting in the queue" : "Queue empty";
      fill($("#events"), r.events.map(function (e) {
        var value = e.kind === "raid" ? n(e.count) + " viewers" : e.amount_usd ? "$" + e.amount_usd.toFixed(2) : "—";
        return h("tr", null, [
          h("td", { class: "muted", text: ago(e.at) }),
          h("td", { text: e.platform + " " + e.kind.replace("_", " ") }),
          h("td", { class: "email", text: e.viewer }),
          h("td", { class: "num", text: value }),
          h("td", { class: "muted", text: e.message || "" }),
          h("td", null, [h("span", { class: "tag " + (STATUS_TAG[e.status] || ""), style: "margin-left:0", text: e.status })]),
        ]);
      }), 6, "No stream events since the server started.");
    });
  }

  var ACTIONS = { set_plan: "Changed plan", disable: "Disabled account", enable: "Enabled account", reset_usage: "Reset usage", disconnect: "Disconnected session" };
  function loadAudit() {
    return api("/admin/api/audit?limit=100").then(function (r) {
      fill($("#audit"), r.entries.map(function (e) {
        return h("tr", null, [
          h("td", { class: "muted", title: new Date(e.at * 1000).toLocaleString(), text: ago(e.at) }),
          h("td", { text: e.admin_email }),
          h("td", { text: ACTIONS[e.action] || e.action }),
          h("td", { class: "email", text: e.target || "" }),
          h("td", { class: "muted", text: e.detail || "" }),
        ]);
      }), 5, "No admin actions yet.");
    });
  }

  // ------------------------------------------------------------- routing

  function refresh() {
    if (state.loading || document.hidden) return;
    state.loading = true;
    var job;
    if (state.tab === "overview") {
      job = Promise.all([api("/admin/api/overview"), api("/admin/api/sessions")]).then(function (r) {
        renderOverview(r[0]); renderSessions(r[1].sessions);
      });
    } else if (state.tab === "users") job = loadUsers();
    else if (state.tab === "stream") job = loadStream();
    else job = loadAudit();
    job.then(function () { $("#fresh").classList.remove("stale"); })
      .catch(function (e) {
        $("#fresh").classList.add("stale");
        if (e.status === 401 || e.status === 403) return showGate(e.status === 403 ? "This account isn't an admin." : "Your session expired. Sign in again.");
        toast(e.message, true);
      })
      .then(function () { state.loading = false; });
  }

  function selectTab(tab) {
    state.tab = tab;
    document.querySelectorAll("[role=tab]").forEach(function (b) { b.setAttribute("aria-selected", b.dataset.tab === tab ? "true" : "false"); });
    document.querySelectorAll("[data-panel]").forEach(function (p) { p.hidden = p.dataset.panel !== tab; });
    try { history.replaceState(null, "", "#" + tab); } catch (e) { /* ignore */ }
    refresh();
  }

  function showGate(note) {
    clearInterval(state.timer);
    $("#app").hidden = true;
    $("#gate").hidden = false;
    $("#gate-note").textContent = note || "Sign in with an admin account.";
    var email = $("#login").elements.email;
    email.focus();
  }

  function start() {
    api("/admin/api/me").then(function (me) {
      $("#gate").hidden = true;
      $("#app").hidden = false;
      $("#admin-email").textContent = me.email;
      var hash = (location.hash || "").slice(1);
      selectTab(["overview", "users", "stream", "audit"].indexOf(hash) >= 0 ? hash : "overview");
      clearInterval(state.timer);
      state.timer = setInterval(function () { if (state.tab !== "users") refresh(); }, REFRESH_MS);
    }).catch(function (e) {
      if (e.status === 404) showGate("The admin dashboard is off. Add your email to ADMIN_EMAILS in .env and restart the server.");
      else if (e.status === 403) showGate("This account isn't an admin. Sign in with an email listed in ADMIN_EMAILS.");
      else if (e.status === 401) { token(null); showGate(); }
      else showGate("Couldn't reach the server: " + e.message);
    });
  }

  // ---------------------------------------------------------------- wiring

  $("#login").addEventListener("submit", function (ev) {
    ev.preventDefault();
    var f = ev.target, btn = f.querySelector("button");
    $("#login-error").textContent = "";
    btn.disabled = true;
    api("/auth/login", { method: "POST", body: { email: f.elements.email.value, password: f.elements.password.value } })
      .then(function (r) { token(r.token); f.reset(); start(); })
      .catch(function (e) { $("#login-error").textContent = e.status === 429 ? "Too many attempts. Wait a minute." : e.message; })
      .then(function () { btn.disabled = false; });
  });
  $("#signout").addEventListener("click", function () { token(null); showGate("Signed out."); });
  document.querySelectorAll("[role=tab]").forEach(function (b) { b.addEventListener("click", function () { selectTab(b.dataset.tab); }); });

  var searchTimer;
  $("#user-filter").addEventListener("input", function (ev) {
    var f = ev.currentTarget;
    clearTimeout(searchTimer);
    searchTimer = setTimeout(function () {
      state.q = f.elements.q.value.trim();
      state.tier = f.elements.tier.value;
      state.offset = 0;
      refresh();
    }, 250);
  });
  $("#user-filter").addEventListener("submit", function (ev) { ev.preventDefault(); });
  $("#prev").addEventListener("click", function () { state.offset = Math.max(0, state.offset - PAGE); refresh(); });
  $("#next").addEventListener("click", function () { state.offset += PAGE; refresh(); });
  document.addEventListener("visibilitychange", function () { if (!document.hidden) refresh(); });
  var resizeTimer;
  window.addEventListener("resize", function () { clearTimeout(resizeTimer); resizeTimer = setTimeout(drawCharts, 150); });

  if (token()) start(); else showGate();
})();
