// Agent factory board: tickets, threads, run transcripts, approvals, team.
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const usd = (n) => '$' + (n ?? 0).toFixed(n >= 1 ? 2 : 4);
const api = async (method, url, body) => {
  const r = await fetch(url, { method, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const j = await r.json();
  if (!r.ok) throw new Error(j.error || r.statusText);
  return j;
};
const role = (r) => `<span class="pill r-${esc(r)}">${esc(r)}</span>`;

const COLUMNS = [
  ['queued', 'Queued', ['queued']],
  ['working', 'Working', ['working', 'waiting_children']],
  ['review', 'In review', ['in_review', 'reviewing']],
  ['changes', 'Changes requested', ['changes_requested']],
  ['human', 'Needs a person', ['awaiting_human']],
  ['done', 'Done', ['done', 'cancelled']],
];

let factory = null;
let openRun = null; // run id whose transcript is on screen

async function loadFactory() { factory = await api('GET', '/api/factory'); }

function renderStatus(d) {
  const s = d.dispatcher;
  const ENGINE = { mock: ['MOCK agents · no cost', '#fff3bf', '#8a6d00'], 'claude-code': ['Claude Code · your login', '#d3f9d8', '#2b8a3e'],
    copilot: ['GitHub Copilot · your login', '#d0ebff', '#1864ab'], anthropic: ['Claude API', '#e5dbff', '#5f3dc4'] }[s.provider] ?? [s.provider, '#eee', '#333'];
  $('#status').innerHTML = `<span><span class="pill" style="background:${ENGINE[1]};color:${ENGINE[2]}">${ENGINE[0]}</span></span>
    <span>${s.running}/${s.max_parallel_runs} agents running</span><span>${d.totals.runs} runs · ${usd(d.totals.cost_usd)} est.</span>
    <button class="secondary small" id="pause">${s.paused ? 'Resume dispatcher' : 'Pause dispatcher'}</button>
    <button class="small" id="new">+ New ticket</button>`;
  $('#pause').onclick = async () => { await api('POST', `/api/dispatcher/${s.paused ? 'resume' : 'pause'}`); refresh(); };
  $('#new').onclick = newTicket;
}

function renderApprovals(list) {
  const el = $('#approvals');
  if (!list.length) { el.className = ''; el.innerHTML = ''; return; }
  el.className = 'approvals';
  el.innerHTML = `<b>${list.length} tool call${list.length > 1 ? 's' : ''} waiting for your approval</b>` + list.map((a) => {
    const input = JSON.parse(a.input);
    return `<div class="a">${role(a.role)} on <a href="#/ticket/${a.ticket_id}">${esc(a.key)}</a> wants to <b>${esc(a.tool)}</b>
      <code>${esc(input.command ?? JSON.stringify(input))}</code>
      <button class="small" data-ok="${a.id}">Allow</button><button class="small danger" data-no="${a.id}">Deny</button></div>`;
  }).join('');
  $$('[data-ok]', el).forEach((b) => (b.onclick = async () => { await api('POST', `/api/approvals/${b.dataset.ok}`, { approve: true }); refresh(); }));
  $$('[data-no]', el).forEach((b) => (b.onclick = async () => {
    const note = prompt('Why? (the agent sees this)') ?? '';
    await api('POST', `/api/approvals/${b.dataset.no}`, { approve: false, note }); refresh();
  }));
}

let showSubs = localStorage.getItem('factory.showSubs') === '1';

async function boardPage() {
  const d = await api('GET', '/api/board');
  if (!showSubs) d.tickets = d.tickets.filter((t) => !t.parent_id);
  renderStatus(d);
  renderApprovals(d.approvals);
  const live = new Set(d.dispatcher.runs.map((r) => r.ticket_id));
  const total = (t) => t.phases_total;
  $('#main').innerHTML = `<div class="board">${COLUMNS.map(([k, title, sts]) => {
    const ts = d.tickets.filter((t) => sts.includes(t.status));
    return `<div class="col"><h3>${title}<span>${ts.length}</span></h3>${ts.map((t) => `<div class="tcard" data-id="${t.id}">
      <div class="k">${esc(t.key)} · ${t.priority === 1 ? 'high' : t.priority === 3 ? 'low' : 'normal'}${t.parent_key ? ` · ↳ ${esc(t.parent_key)}` : ''}</div>
      <div class="t">${esc(t.title)}</div>
      <div class="m">${t.status === 'done' ? '<span class="pill" style="background:#d3f9d8">done</span>' : t.status === 'cancelled' ? '<span class="pill">cancelled</span>'
        : `<span>${t.phase_index + 1}/${total(t)} ${esc(t.phase_title)}</span>${t.role ? role(t.role) : ''}${t.round > 1 ? `<span>round ${t.round}</span>` : ''}`}
        ${live.has(t.id) ? '<span class="pill live">running</span>' : ''}${t.status === 'awaiting_human' ? `<span class="pill r-human">${esc(t.human_kind)}</span>` : ''}
        <span>${usd(t.cost_usd)}</span></div>
        ${t.children ? `<div class="m" style="margin-top:6px"><span class="pill">${t.status === 'waiting_children' ? 'waiting for ' : ''}sub-tickets ${t.children.done}/${t.children.total}</span>${t.children.need_you ? `<span class="pill r-human">${t.children.need_you} need you</span>` : ''}</div>` : ''}</div>`).join('') || '<div class="empty">—</div>'}</div>`;
  }).join('')}</div>
  <p class="muted" style="margin-top:12px"><label class="row" style="font-weight:400"><input type="checkbox" id="subs" style="width:auto" ${showSubs ? 'checked' : ''}> Show sub-tickets on the board</label></p>`;
  $('#subs').onchange = (e) => { showSubs = e.target.checked; localStorage.setItem('factory.showSubs', showSubs ? '1' : '0'); boardPage(); };
  $$('.tcard').forEach((c) => (c.onclick = () => { location.hash = `#/ticket/${c.dataset.id}`; }));
}

function newTicket() {
  const d = document.createElement('dialog');
  d.innerHTML = `<form method="dialog"><h2 style="margin-top:0">New ticket</h2>
    <label>Title</label><input name="title" required placeholder="e.g. CSV export for the orders list">
    <label>What is needed</label><textarea name="description" required placeholder="Describe the request like you would to a team."></textarea>
    <label>Acceptance criteria (optional)</label><textarea name="acceptance" placeholder="- one per line"></textarea>
    <div class="row"><div style="flex:1"><label>Pipeline</label><select name="pipeline">${factory.pipelines.map((p) => `<option value="${esc(p.id)}">${esc(p.title)}</option>`).join('')}</select></div>
    <div style="flex:1"><label>Priority</label><select name="priority"><option value="1">High</option><option value="2" selected>Normal</option><option value="3">Low</option></select></div></div>
    <div id="outs"></div>
    <div class="row" style="justify-content:flex-end;margin-top:14px"><button value="cancel" class="secondary" formnovalidate>Cancel</button><button value="ok">Create</button></div></form>`;
  document.body.append(d);
  // Outputs the chosen pipeline offers: tick which documents and presentations to make.
  const renderOuts = () => {
    const p = factory.pipelines.find((x) => x.id === $('[name=pipeline]', d).value);
    $('#outs', d).innerHTML = p?.outputs?.length ? `<label>Outputs to make <span class="muted" style="font-weight:400">(saved in output/&lt;ticket&gt;/)</span></label>
      <div class="outs">${p.outputs.map((o) => `<label class="out"><input type="checkbox" name="out" value="${esc(o.id)}" ${o.default ? 'checked' : ''}><span><b>${esc(o.label)}</b>${o.description ? `<br><span class="muted">${esc(o.description)}</span>` : ''}</span></label>`).join('')}</div>
      <label>Audience, tone or length for the outputs (optional)</label><input name="output_notes" placeholder="e.g. for the steering group, no jargon, max 8 slides, company colour #00594F">` : '';
  };
  $('[name=pipeline]', d).onchange = renderOuts;
  renderOuts();
  d.addEventListener('close', async () => {
    if (d.returnValue === 'ok') {
      const form = $('form', d);
      const f = Object.fromEntries(new FormData(form));
      delete f.out;
      const outputs = $$('[name=out]:checked', d).map((x) => x.value);
      if ($$('[name=out]', d).length && !outputs.length) { alert('Tick at least one output.'); d.remove(); return; }
      try { const t = await api('POST', '/api/tickets', { ...f, priority: Number(f.priority), ...(outputs.length ? { outputs } : {}) }); location.hash = `#/ticket/${t.id}`; } catch (e) { alert(e.message); }
    }
    d.remove();
  });
  d.showModal();
}

async function ticketPage(id) {
  const [d, b] = await Promise.all([api('GET', `/api/tickets/${id}`), api('GET', '/api/board')]);
  renderStatus(b);
  renderApprovals(b.approvals);
  const t = d.ticket;
  const liveRun = b.dispatcher.runs.find((r) => r.ticket_id === t.id);
  $('#main').innerHTML = `<p><a href="#/board">← Board</a></p>
    <div class="panel"><div class="row" style="justify-content:space-between"><div><span class="muted">${esc(t.key)} · ${esc(d.pipeline.title)}${t.parent_key ? ` · sub-ticket of <a href="#/ticket/${t.parent_id}">${esc(t.parent_key)}</a>` : ''}</span><h2 style="font-size:20px;margin:2px 0">${esc(t.title)}</h2></div>
      <div class="row"><span class="pill">${esc(t.status)}</span>${t.round > 1 ? `<span class="pill">round ${t.round}</span>` : ''}<span class="muted">${usd(t.cost_usd)} est.</span>
      ${!['done', 'cancelled'].includes(t.status) ? '<button class="secondary small" id="cancel">Cancel ticket</button>' : ''}</div></div>
      <div class="phases">${d.pipeline.phases.map((p, i) => t.skipped_phases.includes(p.id) ? `<div class="phase skipped" title="None of its outputs were requested">${esc(p.title)}<br><span class="muted">skipped</span></div>` : `<div class="phase ${i < t.phase_index || t.status === 'done' ? 'done' : i === t.phase_index ? 'cur' : ''}">${i < t.phase_index || t.status === 'done' ? '✓ ' : ''}${esc(p.title)}<br><span class="muted">${p.kind === 'check' ? `check: ${esc(p.role)} ↩ ${esc(p.on_fail)}` : `${esc(p.role)}${p.review ? ` → ${esc(p.review.role)}` : ''}`}${p.human_gate ? ' → you' : ''}</span></div>`).join('')}</div></div>
    ${t.pipeline_changed ? '<p class="muted">This ticket follows the version of the pipeline it started with; the pipeline has been edited since.</p>' : ''}
    ${t.status === 'awaiting_human' && t.human_kind === 'clarification' && d.questions ? questionsPanel(d.questions) : ''}
    ${t.status === 'awaiting_human' && t.human_kind !== 'clarification' ? `<div class="panel human"><h2>Your decision is needed (${esc(t.human_kind)})</h2><p>${esc(t.human_reason)}</p>
      <label>Note for the agents (optional, they will read it)</label><textarea id="note"></textarea>
      <div class="row" style="margin-top:10px">
        ${['gate', 'rounds'].includes(t.human_kind) ? '<button data-act="approve">Approve and move on</button>' : ''}
        ${t.human_kind !== 'gate' ? `<button data-act="resume" class="${t.human_kind === 'rounds' ? 'secondary' : ''}">${t.human_kind === 'blocker' ? 'Answer and resume' : t.human_kind === 'rounds' ? 'Allow another round' : 'Retry'}</button>` : ''}
        <button data-act="send_back" class="secondary">Send back to ${esc(d.pipeline.phases[t.phase_index]?.kind === 'check' ? (d.pipeline.phases.find((x) => x.id === d.pipeline.phases[t.phase_index].on_fail)?.title ?? 'the fix phase') : d.pipeline.phases[t.phase_index]?.role)}</button></div></div>` : ''}
    ${t.refined_request || t.context ? `<div class="panel"><h2>Business context <span class="muted" style="font-weight:400">(agreed in discovery; every later phase works from it)</span></h2>
      ${t.refined_request ? `<h3 style="font-size:13px;margin:4px 0">Refined request</h3><div style="white-space:pre-wrap">${esc(t.refined_request)}</div>` : ''}
      ${t.refined_acceptance ? `<h3 style="font-size:13px;margin:12px 0 4px">Acceptance criteria</h3><div style="white-space:pre-wrap">${esc(t.refined_acceptance)}</div>` : ''}
      ${t.context ? `<details style="margin-top:10px"><summary><b>Full context and sources</b></summary><pre class="file">${esc(t.context)}</pre></details>` : ''}</div>` : ''}
    <div class="cols2"><div>
      <div class="panel"><h2>Request</h2><div style="white-space:pre-wrap">${esc(t.description)}</div>${t.acceptance ? `<h3 style="font-size:13px">Acceptance criteria</h3><div style="white-space:pre-wrap">${esc(t.acceptance)}</div>` : ''}</div>
      <div class="panel"><h2>Thread</h2>${d.comments.map((c) => `<div class="comment ${esc(c.kind)} ${c.author === 'human' ? 'human' : ''}"><div class="h">${role(c.author)}<span>${esc(c.kind)}</span>${c.phase ? `<span>· ${esc(c.phase)}</span>` : ''}<span>· ${esc(c.created_at)}</span></div><div class="b">${esc(c.kind === 'questions' ? (() => { try { return JSON.parse(c.body).text; } catch { return c.body; } })() : c.body)}</div></div>`).join('') || '<div class="empty">No comments yet</div>'}
        <label>Comment as a person</label><textarea id="cm"></textarea><div class="row" style="margin-top:8px"><button class="small" id="post">Post comment</button></div></div>
    </div><div>
      <div class="panel"><h2>Agent runs</h2>${d.runs.length ? `<table><tr><th>Phase</th><th>Role</th><th>Result</th><th>Turns</th><th>Cost</th></tr>${d.runs.map((r) => `<tr class="click" data-run="${esc(r.id)}"><td>${esc(r.phase)} r${r.round}</td><td>${role(r.role)} <span class="muted">${esc(r.kind)}</span></td>
        <td>${r.status === 'running' || r.status === 'waiting_approval' ? `<span class="pill live">${esc(r.status)}</span>` : `${esc(r.outcome && r.outcome !== 'none' ? r.outcome : r.status)}`}</td><td>${r.turns}</td><td>${usd(r.cost_usd)}</td></tr>`).join('')}</table>` : '<div class="empty">No runs yet</div>'}</div>
      ${d.subtickets.length ? `<div class="panel"><h2>Sub-tickets (${d.subtickets.filter((x) => ['done', 'cancelled'].includes(x.status)).length}/${d.subtickets.length} finished)</h2><table>${d.subtickets.map((x) => `<tr class="click" data-sub="${x.id}"><td>${esc(x.key)}</td><td>${esc(x.title)}</td><td><span class="pill ${x.status === 'awaiting_human' ? 'r-human' : ''}">${esc(x.status)}</span></td><td class="muted">${esc(x.phase_title ?? '')}</td></tr>`).join('')}</table></div>` : ''}
      ${outputsPanel(t, d.output)}
      <div class="panel"><h2>Workspace files</h2>${d.files.length ? d.files.map((f) => `<div><a href="#" data-file="${esc(f)}">${esc(f)}</a></div>`).join('') : '<div class="empty">Empty</div>'}</div>
      <div id="viewer"></div>
    </div></div>`;
  $('#answers')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const answers = $$('textarea[data-q]').map((x) => x.value);
    try { await api('POST', `/api/tickets/${id}/answers`, { answers }); route(); } catch (err) { alert(err.message); }
  });
  $$('[data-opt]').forEach((b) => (b.onclick = () => { const ta = $(`textarea[data-q="${b.dataset.q}"]`); ta.value = b.dataset.opt; ta.focus(); }));
  $('#skipq')?.addEventListener('click', async () => { await api('POST', `/api/tickets/${id}/decision`, { action: 'resume', note: 'Skipped the questions: make reasonable assumptions and write them down.' }); route(); });
  $('#cancel')?.addEventListener('click', async () => { if (confirm('Cancel this ticket? A running agent is stopped.')) { await api('POST', `/api/tickets/${id}/decision`, { action: 'cancel' }); route(); } });
  $$('[data-act]').forEach((b) => (b.onclick = async () => {
    try { await api('POST', `/api/tickets/${id}/decision`, { action: b.dataset.act, note: $('#note').value.trim() || undefined }); route(); } catch (e) { alert(e.message); }
  }));
  $('#post').onclick = async () => { const v = $('#cm').value.trim(); if (!v) return; await api('POST', `/api/tickets/${id}/comments`, { body: v }); route(); };
  $$('[data-run]').forEach((tr) => (tr.onclick = () => showRun(tr.dataset.run)));
  $$('[data-sub]').forEach((tr) => (tr.onclick = () => { location.hash = `#/ticket/${tr.dataset.sub}`; }));
  $$('[data-file]').forEach((a) => (a.onclick = async (e) => {
    e.preventDefault();
    openRun = null;
    const p = a.dataset.file;
    const raw = `/api/tickets/${id}/raw?path=${encodeURIComponent(p)}`;
    if (/\.pdf$/i.test(p)) {
      $('#viewer').innerHTML = `<div class="panel"><div class="row" style="justify-content:space-between"><h2 style="margin:0">${esc(p)}</h2><a class="btn" href="${raw}&download=1">Download</a></div><iframe src="${raw}" style="width:100%;height:640px;border:1px solid var(--line);border-radius:8px;margin-top:10px" title="${esc(p)}"></iframe></div>`;
      return;
    }
    if (/\.pptx$/i.test(p)) {
      const pdf = p.replace(/\.pptx$/i, '.pdf');
      const hasPdf = d.output.files.some((x) => x.path === pdf);
      $('#viewer').innerHTML = `<div class="panel"><h2>${esc(p)}</h2><p>PowerPoint file: open it in PowerPoint, Keynote or Google Slides.</p><div class="row"><a class="btn" href="${raw}">Download ${esc(p.split('/').pop())}</a>${hasPdf ? `<a href="#" data-file2="${esc(pdf)}">or preview the PDF version</a>` : ''}</div></div>`;
      $('[data-file2]')?.addEventListener('click', (e) => { e.preventDefault(); $(`[data-file="${CSS.escape(pdf)}"]`)?.click(); });
      return;
    }
    if (/\.(png|jpe?g|gif|webp|svg)$/i.test(p)) {
      $('#viewer').innerHTML = `<div class="panel"><h2>${esc(p)}</h2><img src="${raw}" style="max-width:100%" alt="${esc(p)}"></div>`;
      return;
    }
    const f = await api('GET', `/api/tickets/${id}/file?path=${encodeURIComponent(p)}`);
    const diagrams = /\.mmd$/.test(p) ? [f.content] : [...f.content.matchAll(/```mermaid\n([\s\S]*?)```/g)].map((x) => x[1]);
    $('#viewer').innerHTML = `<div class="panel"><h2>${esc(f.path)}</h2>${diagrams.length ? '<div id="diagrams"></div><details><summary>Source</summary>' : ''}<pre class="file">${esc(f.content)}</pre>${diagrams.length ? '</details>' : ''}</div>`;
    if (diagrams.length) renderDiagrams(diagrams, $('#diagrams'));
  }));
  const target = openRun && d.runs.some((r) => r.id === openRun) ? openRun : liveRun?.run_id;
  if (target) showRun(target);
}

function outputsPanel(t, o) {
  if (!t.outputs.length && !o.files.length) return '';
  const size = (n) => (n < 1024 ? `${n} B` : n < 1048576 ? `${Math.round(n / 1024)} KB` : `${(n / 1048576).toFixed(1)} MB`);
  const icon = (f) => (/\.pdf$/i.test(f) ? 'PDF' : /\.pptx$/i.test(f) ? 'PPTX' : /\.md$/i.test(f) ? 'MD' : 'FILE');
  const row = (f) => `<tr><td><span class="pill ft">${icon(f.path)}</span> <a href="#" data-file="${esc(f.path)}">${esc(f.path.replace('@output/', '').replace('_history/', ''))}</a></td>
    <td>${f.role ? role(f.role) : '<span class="muted">factory</span>'}</td><td class="muted">${esc(f.phase ?? '')}</td><td class="muted">${f.versions > 1 ? `${f.versions} versions` : ''}</td><td class="muted">${size(f.bytes)}</td>
    <td>${/\.(pdf|pptx|md)$/i.test(f.path) ? `<a href="/api/tickets/${t.id}/raw?path=${encodeURIComponent(f.path)}&download=1" title="Download">⬇</a>` : ''}</td></tr>`;
  const main = o.files.filter((f) => !f.history);
  const hist = o.files.filter((f) => f.history);
  return `<div class="panel"><h2>Outputs <span class="muted" style="font-weight:400">· ${esc(o.dir)}/</span></h2>
    ${t.outputs.length ? `<div class="row" style="margin-bottom:8px">${t.outputs.map((x) => `<span class="pill">${esc(x.label)}</span>`).join('')}</div>` : ''}
    ${t.output_notes ? `<div class="muted" style="margin-bottom:8px">Notes: ${esc(t.output_notes)}</div>` : ''}
    ${main.length ? `<table>${main.map(row).join('')}</table>` : '<div class="empty">Nothing yet. The writer and presenter put their files here.</div>'}
    ${hist.length ? `<details style="margin-top:8px"><summary class="muted">Earlier versions (${hist.length})</summary><table>${hist.map(row).join('')}</table></details>` : ''}</div>`;
}

let mermaidLib = null;
async function renderDiagrams(sources, el) {
  try {
    mermaidLib ??= (await import('https://cdn.jsdelivr.net/npm/mermaid@11/dist/mermaid.esm.min.mjs')).default;
    mermaidLib.initialize({ startOnLoad: false, securityLevel: 'strict' });
    for (const [i, src] of sources.entries()) {
      const { svg } = await mermaidLib.render(`d${Date.now()}${i}`, src);
      el.insertAdjacentHTML('beforeend', `<div style="overflow:auto;border:1px solid var(--line);border-radius:8px;margin-bottom:12px;padding:8px;background:#fff">${svg}</div>`);
    }
  } catch (e) { el.innerHTML = `<p class="muted">Could not draw the diagram here (${esc(e.message)}). The source is below; it also opens in any Mermaid viewer.</p>`; }
}

function questionsPanel(q) {
  return `<div class="panel human"><h2>The investigator has questions for you</h2>
    <p><b>Its understanding so far:</b> ${esc(q.understanding)}</p>
    <form id="answers">${q.questions.map((x, i) => `<div style="margin:14px 0"><label>Q${i + 1}. ${esc(x.question)}</label>
      <div class="muted" style="font-size:12px;margin-bottom:6px">Why it matters: ${esc(x.why)}</div>
      ${x.options?.length ? `<div class="row" style="margin-bottom:6px">${x.options.map((o) => `<button type="button" class="secondary small" data-q="${i}" data-opt="${esc(o)}">${esc(o)}</button>`).join('')}</div>` : ''}
      <textarea data-q="${i}" style="min-height:60px" placeholder="Your answer"></textarea></div>`).join('')}
      <div class="row"><button>Send answers</button><button type="button" class="secondary" id="skipq">Skip: let it assume</button></div></form></div>`;
}

// ---- pipelines editor ----
let draft = null; // the pipeline being edited
let draftIsNew = false;

async function pipelinesPage(selected) {
  const d = await api('GET', '/api/pipelines');
  const b = await api('GET', '/api/board');
  renderStatus(b);
  renderApprovals(b.approvals);
  const roles = d.roles;
  if (!draft || (selected && draft.id !== selected && !draftIsNew)) {
    const p = d.pipelines.find((x) => x.id === selected) ?? d.pipelines[0];
    draft = JSON.parse(JSON.stringify(p)); draftIsNew = false;
    delete draft.active_tickets;
  }
  const current = d.pipelines.find((x) => x.id === draft.id);
  const roleOpts = (sel, none) => `${none ? `<option value="">${none}</option>` : ''}${roles.map((r) => `<option value="${esc(r.role)}" ${r.role === sel ? 'selected' : ''}>${esc(r.name)} (${esc(r.role)})</option>`).join('')}`;
  const phaseCard = (ph, i) => `<div class="panel" style="margin-bottom:10px" data-i="${i}">
    <div class="row" style="justify-content:space-between"><b>${i + 1}. ${esc(ph.title || 'New phase')}</b>
      <div class="row"><button class="ghost small" data-up="${i}" ${i === 0 ? 'disabled' : ''}>↑</button><button class="ghost small" data-down="${i}" ${i === draft.phases.length - 1 ? 'disabled' : ''}>↓</button><button class="ghost small" data-del="${i}">Remove</button></div></div>
    <div class="row" style="align-items:flex-start">
      <div style="flex:1"><label>Title</label><input data-f="title" value="${esc(ph.title)}"></div>
      <div style="width:150px"><label>Id</label><input data-f="id" value="${esc(ph.id)}"></div>
      <div style="width:170px"><label>Kind</label><select data-f="kind"><option value="work">Work (+ review)</option><option value="check" ${ph.kind === 'check' ? 'selected' : ''}>Check only</option></select></div>
    </div>
    <div class="row" style="align-items:flex-start">
      <div style="flex:1"><label>${ph.kind === 'check' ? 'Checked by' : 'Done by'}</label><select data-f="role">${roleOpts(ph.role)}</select></div>
      ${ph.kind === 'check'
        ? `<div style="flex:1"><label>If it fails, back to</label><select data-f="on_fail">${draft.phases.slice(0, i).map((x) => `<option value="${esc(x.id)}" ${x.id === ph.on_fail ? 'selected' : ''}>${esc(x.title)}</option>`).join('') || '<option value="">(add an earlier phase)</option>'}</select></div>
           <div style="width:130px"><label>Max failures</label><input type="number" min="1" max="10" data-f="max_rounds" value="${esc(ph.max_rounds ?? 2)}"></div>`
        : `<div style="flex:1"><label>Reviewed by</label><select data-f="review_role">${roleOpts(ph.review?.role, 'No review')}</select></div>
           <div style="width:130px"><label>Review rounds</label><input type="number" min="1" max="10" data-f="max_rounds" value="${esc(ph.review?.max_rounds ?? 2)}" ${ph.review ? '' : 'disabled'}></div>`}
      <div style="width:150px"><label>Person signs off</label><label class="row" style="font-weight:400"><input type="checkbox" data-f="human_gate" style="width:auto" ${ph.human_gate ? 'checked' : ''}> after this phase</label></div>
    </div>
    <label>Goal (what this phase must produce)</label><textarea data-f="goal" style="min-height:56px">${esc(ph.goal)}</textarea>
    <label>${ph.kind === 'check' ? 'Check focus' : 'Review focus'} (optional)</label><input data-f="focus" value="${esc(ph.kind === 'check' ? ph.focus ?? '' : ph.review?.focus ?? '')}">
    ${draft.outputs?.length ? `<label>Runs only when the ticket asks for <span class="muted" style="font-weight:400">(none ticked: always runs)</span></label><div class="row">${draft.outputs.map((o) => `<label class="row" style="font-weight:400;margin:0 10px 0 0"><input type="checkbox" data-when="${esc(o.id)}" style="width:auto" ${ph.when_outputs?.includes(o.id) ? 'checked' : ''}> ${esc(o.label)}</label>`).join('')}</div>` : ''}
  </div>`;
  const outputRow = (o, i) => `<div class="row" data-o="${i}" style="align-items:flex-start;margin-bottom:6px">
    <div style="width:130px"><input data-of="id" value="${esc(o.id)}" placeholder="id"></div><div style="width:190px"><input data-of="label" value="${esc(o.label)}" placeholder="Label"></div>
    <div style="flex:1"><input data-of="description" value="${esc(o.description ?? '')}" placeholder="What the requester gets"></div>
    <label class="row" style="font-weight:400;margin:6px 0 0"><input type="checkbox" data-of="default" style="width:auto" ${o.default ? 'checked' : ''}> ticked by default</label><button class="ghost small" data-odel="${i}">Remove</button></div>`;
  $('#main').innerHTML = `<div class="cols2" style="grid-template-columns:240px 1fr"><div>
      <div class="panel"><h2>Pipelines</h2>${d.pipelines.map((p) => `<div style="margin:6px 0"><a href="#/pipelines/${esc(p.id)}" ${p.id === draft.id && !draftIsNew ? 'style="font-weight:700"' : ''}>${esc(p.title)}</a> <span class="muted">${p.phases.length} phases${p.active_tickets ? ` · ${p.active_tickets} active` : ''}</span></div>`).join('')}
      <div class="row" style="margin-top:12px"><button class="small secondary" id="newp">+ New</button><button class="small secondary" id="dupp">Duplicate</button></div></div>
      <div class="panel muted" style="font-size:13px">A pipeline only decides <b>who picks up the ticket next</b> and in what order. How each role works lives in its <code>agent.md</code>.<br><br>
        <b>Work</b> phase: a role does it; a different role can review it.<br><b>Check</b> phase: a role checks everything so far; failures go back to an earlier phase.<br><br>Saving changes new tickets only. Tickets in progress keep their version.</div>
    </div><div>
      <div class="panel"><div class="row" style="justify-content:space-between"><h2 style="margin:0">${draftIsNew ? 'New pipeline' : esc(draft.title)}</h2>
        <div class="row">${!draftIsNew ? `<button class="danger small" id="delp" ${current?.active_tickets ? 'disabled title="It has tickets in progress"' : ''}>Delete</button>` : ''}<button class="secondary" id="resetp">Discard changes</button><button id="savep">Save pipeline</button></div></div>
        <div class="row" style="align-items:flex-start"><div style="flex:1"><label>Title</label><input id="ptitle" value="${esc(draft.title)}"></div>
        <div style="width:200px"><label>Id</label><input id="pid" value="${esc(draft.id)}" ${draftIsNew ? '' : 'disabled'}></div></div>
        <label>Description</label><input id="pdesc" value="${esc(draft.description)}">
        <div class="phases" style="margin-top:12px">${draft.phases.map((ph, i) => `<div class="phase">${i + 1}. ${esc(ph.title)}<br><span class="muted">${ph.kind === 'check' ? `check: ${esc(ph.role)} ↩ ${esc(ph.on_fail ?? '?')}` : `${esc(ph.role)}${ph.review?.role ? ` → ${esc(ph.review.role)}` : ''}`}${ph.human_gate ? ' → you' : ''}${ph.when_outputs?.length ? `<br>if: ${esc(ph.when_outputs.join(', '))}` : ''}</span></div>`).join('<span style="align-self:center">→</span>')}</div>
        <div id="perr"></div></div>
      <div class="panel"><h2>Outputs the requester can choose <span class="muted" style="font-weight:400">(optional: shown as checkboxes on new tickets)</span></h2>
        ${(draft.outputs ?? []).map(outputRow).join('')}<button class="secondary small" id="addout">+ Add output</button></div>
      ${draft.phases.map(phaseCard).join('')}
      <button class="secondary" id="addph">+ Add phase</button>
    </div></div>`;

  // read the form back into the draft on every change, then re-render the preview
  const sync = () => {
    draft.title = $('#ptitle').value; draft.description = $('#pdesc').value; if (draftIsNew) draft.id = $('#pid').value.trim();
    const outs = $$('[data-o]').map((r) => ({ id: $('[data-of=id]', r).value.trim(), label: $('[data-of=label]', r).value.trim(), description: $('[data-of=description]', r).value.trim() || undefined, default: $('[data-of=default]', r).checked || undefined }));
    draft.outputs = outs.length ? outs : undefined;
    $$('[data-i]').forEach((card) => {
      const i = Number(card.dataset.i); const ph = draft.phases[i];
      const v = (f) => $(`[data-f="${f}"]`, card);
      ph.title = v('title').value; ph.id = v('id').value.trim(); ph.role = v('role').value; ph.goal = v('goal').value;
      ph.human_gate = v('human_gate').checked || undefined;
      const when = $$('[data-when]:checked', card).map((x) => x.dataset.when).filter((x) => draft.outputs?.some((o) => o.id === x));
      ph.when_outputs = when.length ? when : undefined;
      const kind = v('kind').value;
      if (kind === 'check') {
        ph.kind = 'check'; delete ph.review;
        ph.on_fail = v('on_fail')?.value || ph.on_fail; ph.max_rounds = Number(v('max_rounds')?.value || 2); ph.focus = v('focus').value || undefined;
      } else {
        delete ph.kind; delete ph.on_fail; delete ph.max_rounds;
        const rr = v('review_role')?.value;
        ph.review = rr ? { role: rr, max_rounds: Number(v('max_rounds')?.value || 2), focus: v('focus').value || undefined } : undefined;
        delete ph.focus;
      }
    });
  };
  const rerender = () => { sync(); pipelinesPage(draft.id); };
  $$('#main input, #main select, #main textarea').forEach((el) => el.addEventListener(el.tagName === 'SELECT' || el.type === 'checkbox' ? 'change' : 'input', el.tagName === 'SELECT' || el.type === 'checkbox' ? rerender : sync));
  $$('[data-up]').forEach((b) => (b.onclick = () => { sync(); const i = Number(b.dataset.up); [draft.phases[i - 1], draft.phases[i]] = [draft.phases[i], draft.phases[i - 1]]; pipelinesPage(draft.id); }));
  $$('[data-down]').forEach((b) => (b.onclick = () => { sync(); const i = Number(b.dataset.down); [draft.phases[i + 1], draft.phases[i]] = [draft.phases[i], draft.phases[i + 1]]; pipelinesPage(draft.id); }));
  $$('[data-del]').forEach((b) => (b.onclick = () => { sync(); draft.phases.splice(Number(b.dataset.del), 1); pipelinesPage(draft.id); }));
  $('#addout').onclick = () => { sync(); draft.outputs = [...(draft.outputs ?? []), { id: `output-${(draft.outputs?.length ?? 0) + 1}`, label: '' }]; pipelinesPage(draft.id); };
  $$('[data-odel]').forEach((b) => (b.onclick = () => { sync(); draft.outputs.splice(Number(b.dataset.odel), 1); if (!draft.outputs.length) draft.outputs = undefined; pipelinesPage(draft.id); }));
  $('#addph').onclick = () => { sync(); draft.phases.push({ id: `phase-${draft.phases.length + 1}`, title: '', role: roles[0].role, goal: '' }); pipelinesPage(draft.id); };
  $('#resetp').onclick = () => { const id = draftIsNew ? undefined : draft.id; draft = null; draftIsNew = false; pipelinesPage(id); };
  $('#newp').onclick = () => { draft = { id: '', title: '', description: '', phases: [{ id: 'build', title: 'Implementation', role: roles[0].role, goal: '' }] }; draftIsNew = true; pipelinesPage(); };
  $('#dupp').onclick = () => { sync(); draft = { ...JSON.parse(JSON.stringify(draft)), id: `${draft.id}-copy`, title: `${draft.title} (copy)` }; draftIsNew = true; pipelinesPage(); };
  $('#delp')?.addEventListener('click', async () => {
    if (!confirm(`Delete the pipeline "${draft.title}"? Its file in pipelines/ is removed.`)) return;
    try { await api('DELETE', `/api/pipelines/${draft.id}`); draft = null; await loadFactory(); location.hash = '#/pipelines'; } catch (e) { $('#perr').innerHTML = `<div class="comment blocker"><div class="b">${esc(e.message)}</div></div>`; }
  });
  $('#savep').onclick = async () => {
    sync();
    const clean = JSON.parse(JSON.stringify(draft)); // drops undefined fields
    try {
      const r = draftIsNew ? await api('POST', '/api/pipelines', clean) : await api('PUT', `/api/pipelines/${clean.id}`, clean);
      draft = r.pipeline; draftIsNew = false;
      await loadFactory();
      location.hash = `#/pipelines/${draft.id}`;
      setTimeout(() => { $('#perr').innerHTML = `<div class="comment approval"><div class="b">${esc(r.note ?? 'Saved.')}</div></div>`; }, 300);
    } catch (e) { $('#perr').innerHTML = `<div class="comment blocker" style="margin-top:12px"><div class="b">${esc(e.message)}</div></div>`; }
  };
}

function eventHtml(e) {
  const d = e.data;
  const body = {
    system: () => `role ${esc(d.role)} · version ${esc(d.version)} · ${esc(d.model)}<br>tools: ${esc(d.tools.join(', '))}${d.skills.length ? `<br>skills: ${esc(d.skills.join(', '))}` : ''}`,
    brief: () => `<pre>${esc(d.text)}</pre>`,
    thinking: () => `<pre>${esc(d.text)}</pre>`,
    text: () => `<pre>${esc(d.text)}</pre>`,
    tool_use: () => `<b>${esc(d.name)}</b><pre>${esc(JSON.stringify(d.input, null, 2))}</pre>`,
    tool_result: () => `<b>${esc(d.name)}</b>${d.is_error ? ' (error)' : ''}<pre>${esc(d.content)}</pre>`,
    usage: () => `turn ${d.turn} · in ${d.input} · out ${d.output} · cache read ${d.cache_read ?? 0} · ${usd(d.usd)} · stop: ${esc(d.stop_reason)}`,
    approval: () => `${esc(d.tool)}: ${esc(d.status)}${d.note ? ` (${esc(d.note)})` : ''}`,
    error: () => `<pre>${esc(d.message)}</pre>`,
    outcome: () => `${esc(d.status)}${d.outcome ? ` · ${esc(d.outcome.kind)}: ${esc(d.outcome.summary)}` : ''}${d.error ? ` · ${esc(d.error)}` : ''}`,
  }[e.type];
  return `<div class="ev ${esc(e.type)} ${d.is_error ? 'err' : ''}"><div class="h">${esc(e.type)}</div>${body ? body() : esc(JSON.stringify(d))}</div>`;
}

async function showRun(runId) {
  openRun = runId;
  const d = await api('GET', `/api/runs/${runId}`);
  const r = d.run;
  $('#viewer').innerHTML = `<div class="panel"><h2>Transcript: ${role(r.role)} ${esc(r.kind)} · ${esc(r.phase)} round ${r.round}</h2>
    <p class="muted">${esc(r.id)} · ${esc(r.model)} · agent version ${esc(r.agent_version)} · ${r.input_tokens} in / ${r.output_tokens} out / ${r.cache_read_tokens} cached · ${usd(r.cost_usd)}</p>
    <div id="events">${d.events.map(eventHtml).join('')}</div><div id="livetext" class="live"></div></div>`;
}

// ---- team ----
async function teamPage() {
  await loadFactory();
  const b = await api('GET', '/api/board');
  renderStatus(b);
  renderApprovals(b.approvals);
  $('#main').innerHTML = `<div class="panel"><h2>Pipelines</h2>${factory.pipelines.map((p) => `<h3 style="margin:8px 0 4px">${esc(p.title)} <span class="muted">(${esc(p.id)})</span></h3><p class="muted" style="margin:0 0 6px">${esc(p.description)}</p>
    <div class="phases">${p.phases.map((ph, i) => `<div class="phase">${i + 1}. ${esc(ph.title)}<br>${role(ph.role)}${ph.kind === 'check' ? ` <span class="muted">checks ↩ ${esc(ph.on_fail)}</span>` : ''}${ph.review ? ` → ${role(ph.review.role)} <span class="muted">≤${ph.review.max_rounds} rounds</span>` : ''}${ph.human_gate ? ' → <span class="pill r-human">you</span>' : ''}</div>`).join('')}</div>`).join('')}<p><a href="#/pipelines">Edit pipelines →</a></p></div>
    <div class="agents">${factory.agents.map((a) => `<div class="panel"><div class="row" style="justify-content:space-between">${role(a.role)}<span class="muted">v ${esc(a.version)}</span></div>
      <h2 style="margin:8px 0 4px">${esc(a.name)}</h2><p class="muted" style="margin-top:0">${esc(a.description)}</p>
      <table><tr><td>Model</td><td>${esc(a.model)} · effort ${esc(a.effort)}</td></tr><tr><td>At once</td><td>${a.concurrency} (running now: ${b.dispatcher.by_role[a.role] ?? 0})</td></tr>
      <tr><td>Tools</td><td>${esc(a.tools.join(', '))}</td></tr><tr><td>Skills</td><td>${esc(a.skills.join(', ') || '—')}</td></tr>
      <tr><td>Web / MCP</td><td>${a.web ? 'web search & fetch' : 'no web'}${a.mcp_servers.length ? ` · ${esc(a.mcp_servers.join(', '))}${a.mcp_servers.every((m) => factory.mcp_servers.includes(m)) ? '' : ' <span class="pill r-human">not set up</span>'}` : ''}</td></tr>
      <tr><td>Asks first</td><td>${esc(Object.entries(a.permissions).filter(([, v]) => v === 'ask').map(([k]) => k).join(', ') || '—')}</td></tr>
      <tr><td>File</td><td><code>${esc(a.file)}</code></td></tr></table></div>`).join('')}</div>
    <div class="panel"><h2>Skills</h2><table>${factory.skills.map((s) => `<tr><td><b>${esc(s.name)}</b></td><td>${esc(s.description)}</td></tr>`).join('')}</table>
      <p class="muted">Edit the files in <code>agents/</code>, <code>skills/</code> and <code>pipelines/</code>, then restart the factory. Each run records the version of the role it used.</p></div>`;
}

// ---- router + live updates ----
async function route() {
  if (!factory) await loadFactory();
  const h = location.hash || '#/board';
  const m = /^#\/ticket\/(\d+)/.exec(h);
  try {
    if (m) await ticketPage(Number(m[1]));
    else if (h.startsWith('#/team')) await teamPage();
    else if (h.startsWith('#/pipelines')) await pipelinesPage(h.split('/')[2]);
    else await boardPage();
  } catch (e) { $('#main').innerHTML = `<div class="panel">Error: ${esc(e.message)}</div>`; }
}
window.addEventListener('hashchange', () => { openRun = null; route(); });

let pending = null;
const es = new EventSource('/api/stream');
// Re-render on changes, but never while someone is typing a note or comment.
const typing = () => { const a = document.activeElement; return a && ['TEXTAREA', 'INPUT', 'SELECT'].includes(a.tagName) && a.value; };
const scheduleRoute = () => { if (location.hash.startsWith('#/pipelines')) return; clearTimeout(pending); pending = setTimeout(() => (typing() ? scheduleRoute() : route()), 400); };
es.addEventListener('change', scheduleRoute);
es.addEventListener('event', (m) => {
  const e = JSON.parse(m.data);
  if (e.run_id !== openRun || !$('#events')) return;
  $('#livetext').textContent = '';
  $('#events').insertAdjacentHTML('beforeend', eventHtml(e));
});
es.addEventListener('delta', (m) => {
  const d = JSON.parse(m.data);
  if (d.run_id === openRun && $('#livetext')) $('#livetext').textContent += d.delta;
});

route();
