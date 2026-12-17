/* Ergando website: the light/dark switch, the phone menu, "Copy as Markdown", the section list, the landing
   page's conversation and drawn web UI, and the docs search. Every page works without this file: the theme then
   follows the system, the copy button is a link to the Markdown, the drawings hold still, and the search box stays
   hidden. The theme itself is set by a line in each page's head, before the first paint; the choice is kept in
   localStorage only. */
(function () {
  "use strict";

  var root = document.documentElement;
  var KEY = "ergando-theme";
  var dark = window.matchMedia ? window.matchMedia("(prefers-color-scheme: dark)") : null;

  /* ---------- Light and dark ---------- */

  function theme() {
    var chosen = root.getAttribute("data-theme");
    if (chosen === "light" || chosen === "dark") return chosen;
    return dark && dark.matches ? "dark" : "light";
  }

  function labelToggles() {
    var isDark = theme() === "dark";
    document.querySelectorAll("[data-theme-toggle]").forEach(function (button) {
      var label = isDark ? button.getAttribute("data-label-light") : button.getAttribute("data-label-dark");
      if (!label) return;
      button.setAttribute("aria-label", label);
      button.setAttribute("title", label);
    });
  }

  document.querySelectorAll("[data-theme-toggle]").forEach(function (button) {
    button.addEventListener("click", function () {
      var next = theme() === "dark" ? "light" : "dark";
      root.setAttribute("data-theme", next);
      try { localStorage.setItem(KEY, next); } catch (e) { /* private mode: the choice lasts for this page */ }
      labelToggles();
    });
  });
  if (dark && dark.addEventListener) dark.addEventListener("change", labelToggles);
  labelToggles();

  /* ---------- Phone menu (a details element) ---------- */

  document.querySelectorAll("details.menu").forEach(function (menu) {
    var summary = menu.querySelector("summary");
    function label() {
      if (!summary) return;
      var text = menu.open ? summary.getAttribute("data-label-close") : summary.getAttribute("data-label-open");
      if (text) summary.setAttribute("aria-label", text);
    }
    menu.addEventListener("toggle", label);
    menu.addEventListener("click", function (event) {
      var link = event.target instanceof Element ? event.target.closest("a") : null;
      if (link) menu.open = false;
    });
    document.addEventListener("keydown", function (event) {
      if (event.key === "Escape" && menu.open) {
        menu.open = false;
        if (summary) summary.focus();
      }
    });
    document.addEventListener("click", function (event) {
      if (menu.open && event.target instanceof Node && !menu.contains(event.target)) menu.open = false;
    });
    label();
  });

  /* ---------- Copy as Markdown ---------- */

  document.querySelectorAll("a[data-copy-md]").forEach(function (link) {
    var state = link.parentNode ? link.parentNode.querySelector(".copy-state") : null;
    function done(ok) {
      if (!state) return;
      state.textContent = ok ? link.getAttribute("data-copied") || "Copied" : link.getAttribute("data-copy-failed") || "";
      window.setTimeout(function () { state.textContent = ""; }, 2600);
    }
    link.addEventListener("click", function (event) {
      if (!navigator.clipboard || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      var href = link.getAttribute("href");
      var text = fetch(href, { credentials: "same-origin" }).then(function (response) {
        if (!response.ok) throw new Error(String(response.status));
        return response.text();
      });
      var write;
      try {
        // A promise inside ClipboardItem keeps the click's permission while the file loads (Safari needs it)
        write = navigator.clipboard.write([new ClipboardItem({
          "text/plain": text.then(function (t) { return new Blob([t], { type: "text/plain" }); })
        })]);
      } catch (e) {
        write = text.then(function (t) { return navigator.clipboard.writeText(t); });
      }
      write.then(function () { done(true); }, function () {
        text.then(function (t) { return navigator.clipboard.writeText(t); })
          .then(function () { done(true); }, function () { window.location.href = href; });
      });
    });
  });

  /* ---------- "On this page": mark the section in view ---------- */

  var tocLinks = Array.prototype.slice.call(document.querySelectorAll(".docs-toc .toc a[href^='#']"));
  if (tocLinks.length && "IntersectionObserver" in window) {
    var targets = tocLinks.map(function (a) {
      return document.getElementById(decodeURIComponent(a.getAttribute("href").slice(1)));
    });
    var visible = new Set();
    var mark = function () {
      var index = -1;
      for (var i = 0; i < targets.length; i++) if (targets[i] && visible.has(targets[i])) { index = i; break; }
      if (index < 0) return;
      tocLinks.forEach(function (a, i) { a.classList.toggle("on", i === index); });
    };
    var observer = new IntersectionObserver(function (entries) {
      entries.forEach(function (entry) {
        if (entry.isIntersecting) visible.add(entry.target); else visible.delete(entry.target);
      });
      mark();
    }, { rootMargin: "0px 0px -65% 0px" });
    targets.forEach(function (t) { if (t) observer.observe(t); });
  }

  /* ---------- Landing page: the conversation and the drawn web UI ---------- */

  var still = window.matchMedia ? window.matchMedia("(prefers-reduced-motion: reduce)") : { matches: true };
  var observe = "IntersectionObserver" in window;

  // The conversation names the assistant chosen in the tabs above it; its calls come one by one once it is in view
  var chat = document.querySelector("[data-chat]");
  if (chat) {
    var named = function () {
      var tab = document.querySelector(".cl-in:checked");
      tab = tab && document.querySelector('label[for="' + tab.id + '"]');
      if (tab) chat.querySelector("[data-chat-who]").textContent = tab.textContent;
    };
    document.querySelectorAll(".cl-in").forEach(function (input) { input.addEventListener("change", named); });
    named();
    if (observe && !still.matches && chat.getBoundingClientRect().top > window.innerHeight) {
      chat.classList.add("is-wait");
      var reveal = new IntersectionObserver(function (seen) {
        if (seen[0].isIntersecting) { chat.classList.remove("is-wait"); reveal.disconnect(); }
      }, { rootMargin: "0px 0px -20% 0px" });
      reveal.observe(chat);
    }
  }

  // The web UI: runs arrive, wait for an approval and finish, dots run along the lines they take. It moves only while
  // it is in view, the tab is visible and motion is welcome
  var demo = document.querySelector("[data-ui]");
  if (demo && observe) {
    var at = function (selector) { return demo.querySelector(selector); };
    var words = at(".ui-shot").dataset, runList = at(".rt-b"), nowRow = at(".ui-now"), inbox = at(".ui-wait"), card = at(".ap");
    // Per agent: the lines from its source, the line to its tool, the tool, how a run starts and how long it takes
    var agents = {
      ii: { route: "ae", use: "j", tool: "storage.save_attachments", start: "model" },
      nl: { route: "bf", use: "l", tool: "mail.move", start: "work", took: [1.2, 1.4, 1.1] },
      sn: { route: "dh", use: "m", tool: "storage.save", start: "model", took: [6.8, 7.4, 6.1] }
    };
    var seq = 1043, turn = 0, models = {}, rows = runList.children;
    [].forEach.call(rows, function (row) { models[row.dataset.a] = models[row.dataset.a] || row.cloneNode(true); });
    var runOf = function (row) { return { row: row, a: row.dataset.a, no: row.querySelector("b").textContent }; };
    var busy = runOf(rows[0]), waits = runOf(rows[1]), fresh;
    demo.querySelectorAll("path[data-e]").forEach(function (line) {
      var dots = line.cloneNode();
      dots.classList.add("fl-dot");
      line.after(dots);
    });
    var lines = function (ids, mark, on) {
      ids.split("").forEach(function (id) {
        demo.querySelectorAll('[data-e="' + id + '"]').forEach(function (line) { line.classList.toggle(mark, on); });
      });
    };
    var agentName = function (a) { return at('[data-n="' + a + '"] b').textContent; };
    var nowChip = function (r, st, what) {
      var chip = nowRow.querySelector('[data-r="' + r.no + '"]');
      if (!what) { if (chip) chip.remove(); return; }
      if (!chip) {
        chip = document.createElement("span");
        chip.className = "now-c";
        chip.setAttribute("data-r", r.no);
        nowRow.append(chip);
      }
      chip.setAttribute("data-st", st);
      chip.textContent = r.no + " · " + agentName(r.a) + " · " + what;
    };
    var status = function (r, st, took) {
      var chip = r.row.querySelector(".chip");
      chip.setAttribute("data-st", st);
      chip.textContent = words["st" + st.charAt(0).toUpperCase() + st.slice(1)];
      r.row.querySelector(".rt-d").textContent = took ? took.toLocaleString(root.lang, { minimumFractionDigits: 1 }) + " s" : "–";
    };
    var working = function (a, on) { at('[data-n="' + a + '"]').classList.toggle("is-busy", on); };
    // A new run slides in at the top; the oldest drops out below
    var arrive = function (a) {
      var row = models[a].cloneNode(true), subject = models[a].querySelector(".rt-s");
      subject.textContent = subject.textContent.replace(/\d+$/, function (n) { return +n + 1; });
      var r = { row: row, a: a, no: "#" + ++seq };
      row.querySelector("b").textContent = r.no;
      row.querySelector(".rt-s").textContent = subject.textContent;
      status(r, "run");
      if (rows.length > 4) rows[rows.length - 1].remove();
      row.classList.add("is-new");
      runList.prepend(row);
      runList.style.transition = "none";
      runList.style.transform = "translateY(-" + row.offsetHeight + "px)";
      void runList.offsetHeight;
      runList.style.transition = runList.style.transform = "";
      row.classList.remove("is-new");
      nowChip(r, "run", words[agents[a].start]);
      lines(agents[a].route, "is-live", true);
      working(a, true);
      return r;
    };
    var pick = function (values) { return values[turn % values.length]; };
    // One turn, each step with the pause before it: the busy run calls its tool and ends, an invoice arrives, the
    // waiting run is approved and forwards, the new invoice waits in its place, the next run starts
    var steps = [
      [2200, function () { nowChip(busy, "run", words.tool + " " + agents[busy.a].tool); lines(agents[busy.a].use, "is-live", true); }],
      [2000, function () {
        var g = agents[busy.a];
        status(busy, "done", pick(g.took));
        nowChip(busy);
        lines(g.route + g.use, "is-live", false);
        working(busy.a, false);
      }],
      [1600, function () { fresh = arrive("ii"); }],
      [1800, function () { nowChip(fresh, "run", words.tool + " " + agents.ii.tool); lines("j", "is-live", true); }],
      [1600, function () { card.classList.add("is-yes"); }],
      [700, function () {
        card.classList.add("is-gone");
        status(waits, "run");
        nowChip(waits, "run", words.tool + " mail.forward");
        lines("i", "is-wait", false);
        lines("i", "is-live", true);
      }],
      [500, function () { inbox.classList.add("is-empty"); }],
      [1500, function () { status(waits, "done", pick([5.1, 4.8, 5.6])); nowChip(waits); lines("i", "is-live", false); }],
      [1400, function () {
        status(fresh, "wait", pick([3.4, 3.1, 3.7]));
        nowChip(fresh, "wait", words.wait + " mail.forward");
        lines("aej", "is-live", false);
        lines("i", "is-wait", true);
        working("ii", false);
        at("[data-ap]").textContent = fresh.no + " · " + agentName("ii");
        at("[data-ap-s]").textContent = fresh.row.querySelector(".rt-s").textContent;
        card.classList.remove("is-yes");
        inbox.classList.remove("is-empty");
        card.classList.remove("is-gone");
      }],
      [1600, function () { busy = arrive(turn % 2 ? "sn" : "nl"); waits = fresh; turn += 1; }]
    ];
    var step = 0, timer = 0, due = 0, left = steps[0][0], inView = false, moving = false;
    var schedule = function () { due = Date.now() + left; timer = window.setTimeout(tick, left); };
    var tick = function () {
      steps[step][1]();
      step = (step + 1) % steps.length;
      left = steps[step][0];
      schedule();
    };
    var sync = function () {
      var go = inView && !document.hidden && !still.matches;
      if (go === moving) return;
      demo.classList.toggle("is-on", (moving = go));
      if (go) schedule(); else { window.clearTimeout(timer); left = Math.max(0, due - Date.now()); }
    };
    new IntersectionObserver(function (seen) { inView = seen[0].isIntersecting; sync(); }, { threshold: 0.25 }).observe(demo);
    document.addEventListener("visibilitychange", sync);
    if (still.addEventListener) still.addEventListener("change", sync);
  }

  /* ---------- Search over the docs ---------- */

  var searches = document.querySelectorAll("[data-search]");
  if (!searches.length) return;
  var indexes = {};

  function fold(text) {
    return String(text).toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/ß/g, "ss");
  }

  function load(url) {
    if (!indexes[url]) {
      indexes[url] = fetch(url).then(function (r) { return r.json(); }).then(function (entries) {
        return entries.map(function (e) {
          return { e: e, title: fold(e.title), page: fold(e.page), text: fold(e.text) };
        });
      });
    }
    return indexes[url];
  }

  function escapeHtml(text) {
    return String(text).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }

  /* The text folded as the search folds it, and for each of its characters the part of the text it comes from */
  function foldMap(text) {
    var out = "", from = [], to = [];
    for (var i = 0; i < text.length; ) {
      var c = text.charCodeAt(i);
      var n = c >= 0xd800 && c <= 0xdbff && i + 1 < text.length ? 2 : 1;
      var f = c < 128 ? text.charAt(i).toLowerCase() : fold(text.slice(i, i + n));
      for (var k = 0; k < f.length; k++) { from.push(i); to.push(i + n); }
      out += f;
      i += n;
    }
    return { text: out, from: from, to: to };
  }

  /* About 150 characters around the first hit, every hit marked: found in the folded text, so "ubersicht" marks
     "Übersicht", and built from escaped pieces, so a term never lands inside an entity or a tag */
  function excerpt(text, terms) {
    text = String(text);
    var map = foldMap(text);
    var at = -1;
    for (var i = 0; i < terms.length && at < 0; i++) at = map.text.indexOf(terms[i]);
    var start = at < 0 ? 0 : Math.max(0, map.from[at] - 40);
    if (start > 0 && /[\udc00-\udfff]/.test(text.charAt(start))) start--;
    var end = Math.min(text.length, start + 150);
    if (end < text.length && /[\udc00-\udfff]/.test(text.charAt(end))) end++;
    var hits = [];
    terms.forEach(function (term) {
      if (term.length < 2) return;
      for (var p = map.text.indexOf(term); p >= 0; p = map.text.indexOf(term, p + term.length)) {
        var b = map.to[p + term.length - 1];
        while (b < text.length && /[\u0300-\u036f]/.test(text.charAt(b))) b++;
        hits.push([map.from[p], b]);
      }
    });
    hits.sort(function (x, y) { return x[0] - y[0]; });
    var html = start > 0 ? "…" : "";
    var pos = start;
    hits.forEach(function (hit) {
      var a = Math.max(hit[0], pos), b = Math.min(hit[1], end);
      if (b <= a) return;
      html += escapeHtml(text.slice(pos, a)) + "<mark>" + escapeHtml(text.slice(a, b)) + "</mark>";
      pos = b;
    });
    return html + escapeHtml(text.slice(pos, end)) + (end < text.length ? "…" : "");
  }

  function search(entries, query) {
    var terms = fold(query).split(/\s+/).filter(Boolean);
    if (!terms.length) return { terms: terms, hits: [] };
    var hits = [];
    entries.forEach(function (x) {
      var score = 0;
      for (var i = 0; i < terms.length; i++) {
        var t = terms[i];
        var s = 0;
        if (x.title.indexOf(t) >= 0) s += x.title.indexOf(t) === 0 ? 12 : 8;
        if (x.page.indexOf(t) >= 0) s += 3;
        if (x.text.indexOf(t) >= 0) s += 1;
        if (!s) return;
        score += s;
      }
      hits.push({ x: x, score: score + (x.e.level === 1 ? 2 : 0) });
    });
    hits.sort(function (a, b) { return b.score - a.score; });
    return { terms: terms, hits: hits.slice(0, 12) };
  }

  searches.forEach(function (box) {
    var input = box.querySelector("input");
    var list = box.querySelector("[role=listbox]");
    if (!input || !list) return;
    var url = box.getAttribute("data-search");
    var empty = box.getAttribute("data-empty") || "Nothing found";
    var active = -1;

    function options() { return Array.prototype.slice.call(list.querySelectorAll("[role=option]")); }
    function close() {
      list.hidden = true;
      input.setAttribute("aria-expanded", "false");
      input.removeAttribute("aria-activedescendant");
      active = -1;
    }
    function select(i) {
      var all = options();
      if (!all.length) return;
      active = (i + all.length) % all.length;
      all.forEach(function (o, n) { o.setAttribute("aria-selected", n === active ? "true" : "false"); });
      input.setAttribute("aria-activedescendant", all[active].id);
      all[active].scrollIntoView({ block: "nearest" });
    }
    function render() {
      var query = input.value.trim();
      if (!query) { close(); return; }
      load(url).then(function (entries) {
        if (input.value.trim() !== query) return;
        var found = search(entries, query);
        var html = found.hits.map(function (hit, n) {
          var e = hit.x.e;
          var where = e.page === e.title ? e.group : e.page;
          return '<li role="option" id="' + box.id + "-o" + n + '" aria-selected="false"><a href="' + escapeHtml(e.url) + '" tabindex="-1">' +
            '<span class="sr-where">' + escapeHtml(where) + "</span>" +
            '<span class="sr-title">' + escapeHtml(e.title) + "</span>" +
            (e.text ? '<span class="sr-text">' + excerpt(e.text, found.terms) + "</span>" : "") +
            "</a></li>";
        }).join("");
        list.innerHTML = html || '<li class="sr-empty" role="presentation">' + escapeHtml(empty) + "</li>";
        list.hidden = false;
        input.setAttribute("aria-expanded", "true");
        active = -1;
        input.removeAttribute("aria-activedescendant");
      });
    }

    input.addEventListener("focus", function () { load(url); if (input.value.trim()) render(); });
    input.addEventListener("input", render);
    input.addEventListener("keydown", function (event) {
      if (event.key === "ArrowDown") { event.preventDefault(); if (list.hidden) render(); else select(active + 1); }
      else if (event.key === "ArrowUp") { event.preventDefault(); select(active - 1); }
      else if (event.key === "Enter") {
        var all = options();
        var pick = all[active >= 0 ? active : 0];
        var a = pick ? pick.querySelector("a") : null;
        if (a) { event.preventDefault(); window.location.href = a.href; }
      } else if (event.key === "Escape") { if (!list.hidden) { event.stopPropagation(); close(); } else input.blur(); }
    });
    list.addEventListener("mousedown", function (event) { event.preventDefault(); });
    document.addEventListener("click", function (event) {
      if (event.target instanceof Node && !box.contains(event.target)) close();
    });
  });

  // "/" jumps into the visible search box
  document.addEventListener("keydown", function (event) {
    if (event.key !== "/" || event.metaKey || event.ctrlKey || event.altKey) return;
    var target = event.target;
    if (target instanceof HTMLElement && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName))) return;
    var inputs = Array.prototype.slice.call(document.querySelectorAll("[data-search] input"));
    var visible = inputs.filter(function (i) { return i.offsetParent !== null; })[0];
    if (visible) { event.preventDefault(); visible.focus(); }
  });
})();
