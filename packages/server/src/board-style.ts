/** The look of the board. No external assets: fonts and colours are what the device has. */
export const BOARD_CSS = `\
  :root {
    --bg: #0a0f14; --panel: #111922; --panel2: #0d141b; --line: #22303c;
    --green: #38e08a; --amber: #f0b429; --red: #ff5c5c; --cyan: #52ccf0;
    --ink: #d6e2ea; --muted: #7c8b98;
    --ui: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
    --mono: "IBM Plex Mono", "Cascadia Code", Consolas, Menlo, monospace;
  }
  * { box-sizing: border-box; margin: 0; }
  body { background: var(--bg); color: var(--ink); font-family: var(--ui); line-height: 1.55;
    padding: 1.75rem 1.5rem 4rem; max-width: 1160px; margin: 0 auto; -webkit-font-smoothing: antialiased; }
  h1 { font-size: 1rem; letter-spacing: 0.28em; color: #fff; font-weight: 700; }
  h1 small { color: var(--muted); letter-spacing: 0.1em; font-weight: 400; font-size: 0.72rem; }
  h2 { font-size: 0.72rem; letter-spacing: 0.18em; text-transform: uppercase; color: var(--muted);
    margin: 2rem 0 0.8rem; font-weight: 600; }
  header { display: flex; align-items: center; gap: 0.9rem; flex-wrap: wrap;
    border-bottom: 1px solid var(--line); padding-bottom: 1.1rem; }
  .dot { width: 9px; height: 9px; border-radius: 50%; background: var(--muted); flex: none; }
  .dot.ok { background: var(--green); box-shadow: 0 0 8px var(--green); }
  .dot.err { background: var(--red); box-shadow: 0 0 8px var(--red); }
  #status { color: var(--muted); font-size: 0.75rem; }
  #tok { margin-left: auto; }
  #forget { background: none; border: 1px solid var(--muted); color: var(--muted); border-radius: 6px; padding: 0.25rem 0.5rem; font-size: 0.72rem; cursor: pointer; }
  #forget:hover { color: var(--ink); border-color: var(--ink); }
  input, textarea, select, button { font-family: var(--ui); font-size: 0.85rem; }
  input, textarea, select { background: var(--panel2); border: 1px solid var(--line); color: var(--ink);
    padding: 0.6rem 0.75rem; border-radius: 8px; transition: border-color 0.15s; }
  input:focus, textarea:focus, select:focus { outline: none; border-color: var(--cyan); box-shadow: 0 0 0 3px rgba(82,204,240,0.12); }
  button { cursor: pointer; border: 1px solid var(--line); background: var(--panel); color: var(--ink);
    padding: 0.6rem 1.05rem; border-radius: 8px; font-weight: 600; transition: border-color 0.15s, filter 0.15s; }
  button:hover { border-color: var(--cyan); }
  .btn-go { background: var(--cyan); color: #05121a; border-color: var(--cyan); }
  .btn-ok { background: var(--green); color: #04150c; border-color: var(--green); }
  .btn-no { background: transparent; color: var(--red); border-color: var(--red); }
  .btn-go:hover, .btn-ok:hover { filter: brightness(1.08); }
  .card { background: var(--panel); border: 1px solid var(--line); border-radius: 12px; padding: 1.15rem 1.2rem;
    box-shadow: 0 1px 2px rgba(0,0,0,0.22); }
  .muted { color: var(--muted); }
  .cols { display: grid; grid-template-columns: 1fr 322px; gap: 1.6rem; align-items: start; }
  @media (max-width: 820px) { .cols { grid-template-columns: 1fr; } }

  /* Send box — the mobile remote */
  #send { display: grid; gap: 0.7rem; margin: 1.2rem 0 0.4rem; }
  #send .row { display: flex; gap: 0.6rem; flex-wrap: wrap; align-items: center; }
  #send textarea { flex: 1; resize: vertical; min-height: 3rem; min-width: 14rem; }
  #send input.to { width: 8rem; }
  #send .hint { font-size: 0.74rem; flex-basis: 100%; margin-top: 0.05rem; }
  @media (max-width: 520px) { #send .row { flex-direction: column; align-items: stretch; } #send input.to { width: 100%; } }

  #approvals:not(:empty), #collisions:not(:empty) { margin-top: 1.1rem; }
  /* Approvals — needs your OK */
  .approve { border-color: var(--amber); background: rgba(240,180,41,0.07); display: grid; gap: 0.6rem;
    margin-bottom: 0.7rem; }
  .approve .q { color: #fff; }
  .approve .cmd { color: var(--amber); font-family: var(--mono); font-size: 0.82rem; }
  .approve .btns { display: flex; gap: 0.5rem; }

  /* Collision banner */
  .collision { border-color: var(--red); background: rgba(255,92,92,0.08); color: #fff;
    margin-bottom: 0.7rem; }
  .collision .why { color: var(--muted); font-size: 0.82rem; margin-top: 0.3rem; }

  /* Delegation tree */
  .task { border-top: 1px solid var(--line); padding: 0.9rem 0; }
  .task:first-child { border-top: 0; }
  .task .line1 { color: var(--ink); }
  .task .who { color: #fff; font-weight: 600; }
  .task .arrow { color: var(--muted); }
  .task .cmd { color: var(--ink); font-family: var(--mono); font-size: 0.85rem;
    background: var(--panel2); border-left: 2px solid var(--line); padding: 0.35rem 0.6rem;
    border-radius: 0 4px 4px 0; margin: 0.35rem 0 0.2rem; white-space: pre-wrap; word-break: break-word; }
  .reply { margin: 0.3rem 0 0 1rem; padding-left: 0.7rem; border-left: 2px solid var(--green);
    color: var(--ink); font-size: 0.85rem; }
  .reply.fail { border-left-color: var(--red); }
  .reply .r-who { color: var(--green); font-weight: 600; }
  .reply.fail .r-who { color: var(--red); }
  .refs { display: flex; flex-wrap: wrap; gap: 0.4rem; margin-top: 0.3rem; align-items: center; }
  .refs a, .refs .sha { font-family: var(--mono); font-size: 0.72rem; color: var(--cyan);
    border: 1px solid var(--line); border-radius: 3px; padding: 0.05rem 0.4rem; }
  .refs .sha { color: var(--muted); }
  .st { display: inline-block; border-radius: 4px; padding: 0.05rem 0.45rem; font-size: 0.66rem;
    font-weight: 700; letter-spacing: 0.05em; border: 1px solid; margin-left: 0.4rem; vertical-align: 1px; }
  .st.waiting { color: var(--amber); border-color: var(--amber); }
  .st.needsok { color: var(--amber); border-color: var(--amber); background: rgba(240,180,41,0.12); }
  .st.running { color: var(--cyan); border-color: var(--cyan); }
  .st.done { color: var(--green); border-color: var(--green); }
  .st.noop { color: var(--amber); border-color: var(--amber); background: rgba(240,180,41,0.10); }
  .st.failed { color: var(--red); border-color: var(--red); }
  .when { color: var(--muted); font-size: 0.72rem; }

  /* Roster + editing + activity */
  .agent { display: flex; align-items: baseline; gap: 0.55rem; padding: 0.55rem 0; border-top: 1px solid var(--line); }
  .agent:first-child { border-top: 0; padding-top: 0.1rem; }
  .agent .name { color: #fff; font-weight: 600; font-size: 0.85rem; }
  .agent .doing { color: var(--muted); font-size: 0.78rem; }
  .agent .busy { color: var(--amber); }
  .grid { width: 100%; border-collapse: collapse; font-size: 0.8rem; }
  .grid th { color: var(--muted); font-weight: 600; font-size: 0.72rem; }
  .grid th, .grid td { text-align: left; vertical-align: top; padding: 0.35rem 0.6rem 0.35rem 0; }
  .grid tr + tr td { border-top: 1px solid var(--line); }
  .grid .name { color: #fff; font-weight: 600; }
  .grid .pdot { display: inline-block; margin-right: 0.4rem; }
  .pdot.idle { background: var(--muted); }
  .edit { padding: 0.55rem 0; border-top: 1px solid var(--line); font-size: 0.85rem; }
  .edit:first-child { border-top: 0; padding-top: 0.1rem; }
  .edit b { color: #fff; } .edit .file { color: var(--cyan); font-family: var(--mono); font-size: 0.8rem; }
  .edit .clash { color: var(--red); }
  .ev { padding: 0.5rem 0; border-top: 1px solid var(--line); font-size: 0.8rem; color: var(--ink); line-height: 1.5; }
  .ev:first-child { border-top: 0; padding-top: 0.1rem; }
  .ev .t { color: var(--muted); font-size: 0.72rem; }
  #comms { max-height: 44vh; overflow-y: auto; }
  .empty { color: var(--muted); font-size: 0.85rem; }
  /* Tabs (Board | Map) */
  .tabs { display: flex; gap: 0.5rem; margin: 1.3rem 0 0.4rem; }
  .tabs button { background: var(--panel2); font-size: 0.85rem; padding: 0.55rem 1.15rem; }
  .tabs button.active { background: var(--cyan); color: #05121a; border-color: var(--cyan); }
  select.to { width: 11rem; }
  @media (max-width: 520px) { select.to { width: 100%; } }
  /* Command map — hierarchy of who directs whom */
  .tree { font-family: var(--mono); font-size: 0.84rem; }
  .root { color: #fff; font-weight: 700; letter-spacing: 0.04em; }
  .root .sub { color: var(--muted); font-weight: 400; font-size: 0.72rem; }
  .cmdr { margin-top: 0.9rem; padding-left: 0.7rem; border-left: 3px solid var(--cyan); }
  .cmdr.you { border-left-color: var(--green); }
  .kid { margin: 0.35rem 0 0 1.1rem; padding-left: 0.8rem; border-left: 1px solid var(--line); }
  .agent-node { cursor: pointer; display: inline-flex; align-items: center; gap: 0.4rem;
    border: 1px solid var(--line); border-radius: 6px; padding: 0.2rem 0.55rem; margin: 0.15rem 0; }
  .agent-node:hover { border-color: var(--cyan); background: var(--panel2); }
  .agent-node .nm { color: #fff; font-weight: 600; }
  .agent-node .rn { color: var(--muted); font-size: 0.72rem; }
  .pdot { width: 8px; height: 8px; border-radius: 50%; flex: none; }
  .pdot.on { background: var(--green); box-shadow: 0 0 6px var(--green); }
  .pdot.off { background: var(--muted); }
  .pdot.low { background: var(--amber); box-shadow: 0 0 6px var(--amber); }
  #filter { width: 100%; margin-bottom: 0.5rem; }
  #rules .rule { padding: 0.4rem 0; border-top: 1px solid var(--line); font-size: 0.85rem; }
  #rules .rule:first-child { border-top: 0; }
  #rules .rule .by { color: var(--muted); font-size: 0.72rem; }
  #ruleform { display: flex; gap: 0.5rem; margin-top: 0.6rem; }
  #ruleform input { flex: 1; }
  #notify { font-size: 0.78rem; padding: 0.35rem 0.7rem; }
  .edge { color: var(--muted); }
  .tline { color: var(--ink); margin: 0.15rem 0; }
  .tline .st { margin-left: 0.4rem; }
  .avail { margin-top: 0.9rem; color: var(--muted); }
  .cmdhint { color: var(--cyan); font-size: 0.78rem; margin-left: 0.5rem; }
`;
