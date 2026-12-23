import { TURN_LIMITS } from "@tower/shared";

/**
 * The board's conversations: who is talking, what needs a person, and what a person can do
 * about it. Pieces of the page in board.ts, whose helpers (`el`, `fmtAge`, `poll`, …) the
 * script uses. Like there, agents' text only ever goes through textContent.
 */

export const THREADS_CSS = `
  .thread { border-top: 1px solid var(--line); padding: 0.8rem 0; }
  .thread:first-child { border-top: 0; padding-top: 0.1rem; }
  .thread .head { display: flex; flex-wrap: wrap; align-items: baseline; gap: 0.5rem; width: 100%;
    background: none; border: 0; padding: 0; text-align: left; font-weight: 400; }
  .thread .who { color: #fff; font-weight: 600; font-size: 0.88rem; }
  .thread.needs { border-left: 3px solid var(--amber); padding-left: 0.8rem; }
  .thread .why { color: var(--amber); font-size: 0.82rem; margin: 0.35rem 0; }
  .line { font-size: 0.84rem; margin: 0.3rem 0; white-space: pre-wrap; word-break: break-word; }
  .line .from { color: var(--cyan); font-weight: 600; }
  .line.held { opacity: 0.75; }
  .acts { display: flex; flex-wrap: wrap; gap: 0.5rem; align-items: center; margin-top: 0.6rem; }
  .acts button, .acts select, .acts input { padding: 0.4rem 0.75rem; font-size: 0.8rem; }
  .acts input { flex: 1; min-width: 11rem; }
  .limit { display: inline-flex; align-items: center; gap: 0.4rem; font-size: 0.78rem; color: var(--muted); }
  .warn { flex-basis: 100%; border: 1px solid var(--amber); border-radius: 8px; padding: 0.7rem 0.8rem;
    margin-top: 0.5rem; font-size: 0.82rem; background: rgba(240,180,41,0.07); }
  .warn .acts { margin-top: 0.5rem; }
  .oops { color: var(--red); font-size: 0.82rem; margin-top: 0.5rem; }
  .sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
  #needs:not(:empty) { margin-top: 1.1rem; }
  #turns { display: grid; gap: 0.4rem; margin-bottom: 0.8rem; }
`;

/** `say` is for screen readers: what came of a tap. */
export const NEEDS_HTML = `<div id="needs"></div>
<div id="say" class="sr" role="alert"></div>`;

export const THREADS_HTML = `
      <h2 id="conversations" tabindex="-1">Conversations — agents talking with each other</h2>
      <div class="card">
        <div id="turns"></div>
        <div id="threads"><span class="empty">No conversations yet.</span></div>
      </div>
`;

export const THREADS_JS = String.raw`
  // --- conversations -----------------------------------------------------
  var TURN_LIMITS = ${JSON.stringify(TURN_LIMITS)};
  var WHY = {
    limit: "They have sent as much as agents may with nobody checking. Read along, then let them go on or stop them.",
    repeating: "The last few messages say the same thing, so they may be going in circles.",
    stopped: "A person stopped this. Nothing gets through until somebody lets them go on."
  };
  var QUIET_MS = 10 * 60 * 1000;
  // By thread, or by repo for the team's limit.
  var opened = byName();  // threads somebody unfolded, or folded
  var drafts = byName();  // replies being written
  var picked = byName();  // limits chosen, but not set yet
  var asked = byName();   // limits waiting for a yes: what was chosen, and the warning
  var busy = byName();    // where something is on its way
  var oops = byName();    // what went wrong there
  var keyed = byName();   // buttons by what they do, to find one again after a redraw
  var focusNext = null;

  function say(text) { document.getElementById("say").textContent = text; }

  // Rebuilding would take away what somebody is typing in.
  function handsOn(host) {
    var at = document.activeElement;
    return Boolean(at && /^(input|select|textarea)$/i.test(at.tagName) && host.contains(at));
  }
  function handsOnThreads() {
    return handsOn(document.getElementById("threads")) || handsOn(document.getElementById("turns"));
  }

  // A redraw replaces the button that has the focus, and without it a keyboard starts over
  // at the top of the page.
  function takeFocus() {
    var at = document.activeElement;
    var key = focusNext || (at && at.getAttribute && at.getAttribute("data-key"));
    focusNext = null;
    keyed = byName();
    return handsOn(document.body) ? null : key; // they are writing somewhere else by now
  }
  function giveFocus(key) {
    if (!key) return;
    var again = keyed[key];
    if (!again || again.disabled) {
      again = keyed["head:" + key.slice(key.indexOf(":") + 1)] || document.getElementById("conversations");
    }
    again.focus({ preventScroll: true });
  }
  function mark(node, key) { node.setAttribute("data-key", key); keyed[key] = node; return node; }

  function button(cls, text, onTap, key) {
    var b = el("button", cls, text);
    b.setAttribute("type", "button");
    b.addEventListener("click", onTap);
    return mark(b, key);
  }

  function placeOf(body) { return body.threadId || "repo:" + body.repo; }

  // Do something about a conversation or a limit, and show there what came of it.
  function act(path, body, ask) {
    var at = placeOf(body);
    if (busy[at]) return Promise.resolve(false); // a second tap
    busy[at] = true;
    delete oops[at];
    say("");
    if (body.threadId) opened[body.threadId] = true; // to see what came of it
    if (handsOnThreads()) { // or nothing is redrawn
      document.activeElement.blur();
      focusNext = "head:" + at;
    }
    refresh();
    function failed(text) { oops[at] = text; say(text); return false; }
    return fetch("api/" + path, {
      method: "POST",
      headers: authHeaders({ "content-type": "application/json" }),
      body: JSON.stringify(body)
    }).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (j) {
        if (r.ok) { say("Done."); return true; }
        if (j.confirm && ask) { ask(j.error); return false; }
        return failed(r.status === 401 ? "Not done: enter the token top right first." : "Not done: " + (j.error || "error " + r.status));
      });
    }).catch(function () {
      return failed("No answer from Tower, so this may or may not have arrived. Look again when the board is back, before you repeat it.");
    }).then(function (ok) {
      delete busy[at];
      refresh();
      return ok;
    });
  }

  // How many turns agents may take unwatched. Choosing changes nothing yet: with the arrow
  // keys one passes every limit on the way. The server asks back above 15, in its words.
  function limitPicker(label, current, path, body) {
    var at = placeOf(body);
    var question = asked[at];
    var box = el("div", "limit");
    var sel = el("select");
    sel.setAttribute("aria-label", label);
    TURN_LIMITS.concat(TURN_LIMITS.indexOf(current) < 0 ? [current] : []).forEach(function (n) {
      var o = el("option", "", n + " turns");
      o.value = String(n);
      sel.appendChild(o);
    });
    var chosen = question ? question.turns : picked[at] === undefined ? current : picked[at];
    sel.value = String(chosen);
    var warn = question && el("div", "warn");
    function send(turns, confirmed) {
      delete asked[at];
      delete picked[at];
      var full = { turns: turns };
      Object.keys(body).forEach(function (k) { full[k] = body[k]; });
      if (confirmed) full.confirmed = true;
      act(path, full, function (warning) {
        asked[at] = { turns: turns, warning: warning };
        say(warning);
        focusNext = "keep:" + at;
      });
    }
    var set = button("btn-go", "Set", function () { send(Number(sel.value), false); }, "set:" + at);
    set.setAttribute("aria-label", "Set: " + label);
    set.disabled = Boolean(busy[at] || question || chosen === current);
    sel.addEventListener("change", function () {
      delete asked[at];
      if (warn) warn.hidden = true;
      picked[at] = Number(sel.value);
      set.disabled = Boolean(busy[at] || picked[at] === current);
    });
    box.appendChild(el("span", "", label));
    box.appendChild(sel);
    box.appendChild(set);
    if (!question) return [box];
    warn.appendChild(el("div", "", "⚠ " + question.warning));
    var acts = el("div", "acts");
    acts.appendChild(button("btn-no", "Yes, up to " + question.turns + " turns", function () { send(question.turns, true); }, "yes:" + at));
    acts.appendChild(button("", "Keep " + current, function () { delete asked[at]; focusNext = "head:" + at; refresh(); }, "keep:" + at));
    warn.appendChild(acts);
    return [box, warn];
  }

  function nameOf(id) { return id === "board" ? "You" : id; }

  // Whom one can write to: not the people who wrote from the board themselves.
  function agentsIn(t) {
    return t.participants.filter(function (p) { return p !== "board" && (t.people || []).indexOf(p) < 0; });
  }

  function replyBox(t) {
    var form = el("form", "acts");
    var others = agentsIn(t);
    var last = (t.recent || []).filter(function (l) { return !l.human; }).pop();
    var to = el("select");
    to.setAttribute("aria-label", "who to write to");
    others.forEach(function (p) { var o = el("option", "", "to " + p); o.value = p; to.appendChild(o); });
    var draft = drafts[t.id] || { to: last ? last.from : others[0], text: "" };
    to.value = others.indexOf(draft.to) < 0 ? others[0] || "" : draft.to;
    var text = el("input");
    text.setAttribute("placeholder", "write to them — this also lets them go on");
    text.setAttribute("autocomplete", "off");
    text.value = draft.text;
    function keep() { drafts[t.id] = { to: to.value, text: text.value }; }
    text.addEventListener("input", keep);
    to.addEventListener("change", keep);
    var send = mark(el("button", "btn-go", "Send"), "send:" + t.id);
    send.setAttribute("type", "submit");
    send.disabled = Boolean(busy[t.id]);
    form.appendChild(to); form.appendChild(text); form.appendChild(send);
    form.addEventListener("submit", function (e) {
      e.preventDefault();
      var body = text.value.trim();
      if (!body || !to.value) return;
      act("message", { repo: t.repo, toAgentId: to.value, body: body, threadId: t.id }).then(function (ok) {
        if (!ok) return; // the draft is still there
        delete drafts[t.id];
        refresh();
      });
    });
    return form;
  }

  function threadCard(t, now) {
    var needs = Boolean(t.needsHuman);
    var open = opened[t.id] === undefined ? needs : opened[t.id];
    var card = el("div", "thread" + (needs ? " needs" : ""));
    var head = button("head", undefined, function () { opened[t.id] = !open; refresh(); }, "head:" + t.id);
    head.setAttribute("aria-expanded", String(open));
    head.appendChild(el("span", "who", (open ? "▾ " : "▸ ") + t.participants.map(nameOf).join(" ↔ ")));
    if (needs) head.appendChild(el("span", "st needsok", t.needsHuman === "stopped" ? "stopped" : "needs human"));
    head.appendChild(el("span", "when", t.turns + " of " + t.limit + " turns · " + fmtAge(now - t.updatedAt) + " ago"));
    if (t.held) head.appendChild(el("span", "st waiting", t.held + " held"));
    card.appendChild(head);
    if (!open) return card;

    if (needs) card.appendChild(el("div", "why", WHY[t.needsHuman] || ""));
    (t.recent || []).forEach(function (l) {
      var row = el("div", "line" + (l.held ? " held" : ""));
      row.appendChild(el("span", "from", nameOf(l.from) + (l.kind === "task" ? " (task): " : ": ")));
      row.appendChild(el("span", "", l.body));
      if (l.held) row.appendChild(el("span", "st waiting", "held"));
      card.appendChild(row);
    });
    if (t.steppedIn) {
      card.appendChild(el("div", "when", nameOf(t.steppedIn.who) + " let them go on " + fmtAge(now - t.steppedIn.at) + " ago. " +
        "Nobody on your team? Then an agent did: see who has the token."));
    }
    var acts = el("div", "acts");
    function tap(cls, text, path) {
      var b = button(cls, text, function () { act(path, { threadId: t.id }); }, path + ":" + t.id);
      b.disabled = Boolean(busy[t.id]);
      acts.appendChild(b);
    }
    if (needs || t.held) tap("btn-ok", "Let them go on", "thread/continue");
    if (t.needsHuman !== "stopped") tap("btn-no", "Stop", "thread/stop");
    limitPicker("Here they may take", t.limit, "thread/limit", { threadId: t.id }).forEach(function (n) { acts.appendChild(n); });
    card.appendChild(acts);
    if (agentsIn(t).length) card.appendChild(replyBox(t));
    if (oops[t.id]) card.appendChild(el("div", "oops", oops[t.id]));
    return card;
  }

  // One row per repo, for everything its agents say to each other. Agents that are running
  // read its name from git; in a conversation it is whatever a model called it.
  function renderTurns(data) {
    var host = document.getElementById("turns");
    var repos = [];
    ((data.workers || []).length ? data.workers : data.threads || []).forEach(function (x) {
      if (x.repo && repos.indexOf(x.repo) < 0) repos.push(x.repo);
    });
    host.replaceChildren();
    repos.slice(0, 8).forEach(function (repo) {
      var set = (data.turnSettings || []).filter(function (s) { return s.repo === repo.toLowerCase(); })[0];
      limitPicker("Agents on " + repo + " may take", set ? set.turns : TURN_LIMITS[0], "settings/turns", { repo: repo })
        .forEach(function (n) { host.appendChild(n); });
      var wrong = oops[placeOf({ repo: repo })];
      if (wrong) host.appendChild(el("div", "oops", wrong));
    });
  }

  function renderThreads(data) {
    var threads = data.threads || [];
    var waiting = threads.filter(function (t) { return t.needsHuman && t.needsHuman !== "stopped"; });
    var needs = document.getElementById("needs");
    needs.replaceChildren();
    if (waiting.length) {
      var box = el("div", "card approve");
      box.appendChild(el("div", "q", "🙋 " + (waiting.length === 1 ? "A conversation needs you: " : waiting.length + " conversations need you, first ") +
        waiting[0].participants.map(nameOf).join(" ↔ ")));
      var btns = el("div", "btns");
      btns.appendChild(button("btn-ok", "Look", function () {
        opened[waiting[0].id] = true;
        setView("board");
        refresh();
        document.getElementById("conversations").scrollIntoView({ behavior: "smooth" });
      }, "look:" + waiting[0].id));
      box.appendChild(btns);
      needs.appendChild(box);
    }

    var host = document.getElementById("threads");
    if (handsOnThreads()) return;
    renderTurns(data);
    host.replaceChildren();
    if (!threads.length) host.appendChild(el("span", "empty", "No conversations yet."));
    waiting.concat(threads.filter(function (t) { return waiting.indexOf(t) < 0; }))
      .forEach(function (t) { host.appendChild(threadCard(t, data.now)); });
  }

  // How an agent can be reached: a window Tower wakes, one it can't, or a worker.
  var MODES = { listening: "listening", interactive: "panel", worker: "worker" };
  function reachOf(data) {
    var reach = byName();
    (data.sessions || []).forEach(function (s) {
      var r = (reach[s.agentId] = reach[s.agentId] || { modes: [], waiting: false });
      var mode = MODES[s.mode] || s.mode;
      if (r.modes.indexOf(mode) < 0) r.modes.push(mode);
      // It took a task and then went still: most likely it stands at a permission question.
      if (s.mode === "listening" && s.quietSince && data.now - s.quietSince >= QUIET_MS) r.waiting = true;
    });
    return reach;
  }
`;
