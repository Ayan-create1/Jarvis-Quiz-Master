/* JARVIS widget UI. State lives in the main process; this file renders it. */
(() => {
  const api = window.jarvis;
  const esc = JarvisMD.esc;
  const md = (s) => JarvisMD.render(s, window.katex);
  const LETTERS = 'ABCDEFGH';
  const view = document.getElementById('view');

  let S = null; // latest state from main
  const ui = {
    tab: 'hud',
    subjectId: null,
    probIdx: {}, // subjectId -> index of shown daily problem
    drafts: {}, // problemId -> {choice, text}
    showSolution: {},
    revealed: {}, // FRQ solution revealed, awaiting self-grade
    aiMode: {}, // FRQ answered by typing for AI grading instead of self-grading
    addingSubject: false,
    routeSubjectId: null,
    ingesting: [],
    archive: { subject: 'all', result: 'all', source: 'all', open: new Set() },
    exam: { subjectId: null, size: 10 },
    practice: { setId: null, idx: 0 },
    keySaved: '',
    firstRender: true,
  };

  // ---------- utils ----------
  const byId = (id) => S.problems.find((p) => p.id === id);
  const subj = (id) => S.subjects.find((s) => s.id === id);
  const answered = (p) => p.attempts.length > 0 && !p.inRetry;
  const last = (p) => p.attempts[p.attempts.length - 1];
  const pct = (x) => `${Math.round(x * 100)}%`;
  const plural = (n, w) => `${n} ${w}${n === 1 ? '' : w === w.toUpperCase() ? 'S' : 's'}`;
  function fmtDay(key) {
    const [y, m, d] = key.split('-').map(Number);
    return new Date(y, m - 1, d).toLocaleDateString('en-US', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' }).toUpperCase();
  }
  function statusOf(p) {
    if (p.attempts.length) return p.status;
    return p.date < S.today ? 'skipped' : 'new';
  }
  const STATUS_LABEL = { correct: 'CORRECT', partial: 'PARTIAL', incorrect: 'INCORRECT', new: 'OPEN', skipped: 'SKIPPED' };

  function toast(message, kind = 'info', ms = 5500) {
    const el = document.createElement('div');
    el.className = `toast ${kind}`;
    el.textContent = message;
    document.getElementById('toasts').appendChild(el);
    setTimeout(() => el.remove(), ms);
  }
  async function run(fn, okMsg) {
    try {
      const r = await fn();
      if (okMsg) toast(okMsg, 'success');
      return r;
    } catch (e) {
      toast(e.message, 'error', 8000);
      return undefined;
    }
  }

  // ---------- clock ----------
  function tickClock() {
    const d = new Date();
    const day = d.toLocaleDateString('en-US', { weekday: 'short' }).toUpperCase();
    const date = `${d.getDate()} ${d.toLocaleDateString('en-US', { month: 'short' }).toUpperCase()}`;
    const time = d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
    document.getElementById('clock').textContent = `${day} ${date} · ${time}`;
  }

  // ---------- shared pieces ----------
  function reactor(thinking) {
    return `<div class="reactor ${thinking ? 'thinking' : ''}"><span class="ring r1"></span><span class="ring r2"></span><span class="core"></span></div>`;
  }
  const STATUS_TEXT = { calibrated: 'CALIBRATED', attn: 'NEEDS ATTN', critical: 'CRITICAL', nodata: 'NO DATA' };

  function problemCard(p, opts = {}) {
    const done = answered(p);
    const a = done ? last(p) : null;
    const draft = ui.drafts[p.id] || {};
    const grading = !!S.busy[`grade:${p.id}`];
    let h = `<div class="prob" data-pid="${p.id}"><div class="md">${md(p.prompt)}</div>`;

    if (p.kind === 'mcq') {
      h += '<div class="choices">';
      p.choices.forEach((c, i) => {
        let cls = '';
        if (done) cls = i === p.correctChoice ? 'right' : i === a.answer ? 'wrong' : '';
        else if (draft.choice === i) cls = 'sel';
        h += `<button class="choice ${cls}" data-action="choose" data-pid="${p.id}" data-i="${i}" ${done || grading ? 'disabled' : ''}>
          <span class="ltr">${LETTERS[i]}</span><span class="md">${md(c)}</span></button>`;
      });
      h += '</div>';
    } else if (done) {
      if (!a.selfGraded) h += `<div class="your-answer"><span class="lbl c">YOUR ANALYSIS</span><div class="ans">${esc(a.answer)}</div></div>`;
    } else if (ui.aiMode[p.id]) {
      h += `<textarea class="frq" data-key="frq-${p.id}" data-pid="${p.id}" ${grading ? 'disabled' : ''}
        placeholder="Type your analysis. Show your reasoning. Plain-text math is fine, e.g. E = kQz/(z^2+R^2)^(3/2)">${esc(draft.text || '')}</textarea>`;
    } else if (!ui.revealed[p.id]) {
      h += `<div class="source" style="color:var(--text)">Work it out on paper. When you're ready, reveal the solution and grade yourself.</div>`;
    }

    for (let i = 0; i < (p.hintsRevealed || 0) && i < p.hints.length; i++) {
      h += `<div class="hint"><span class="lbl">DIAGNOSTIC ${i + 1}/${p.hints.length}</span><div class="md">${md(p.hints[i])}</div></div>`;
    }
    if (p.sourceRef) h += `<div class="source">SOURCE DATA: ${esc(p.sourceRef)}</div>`;

    const hintsLeft = (p.hintsRevealed || 0) < p.hints.length;
    const selfGrading = p.kind === 'frq' && !done && !ui.aiMode[p.id];
    const hintBtn = `<button class="btn" data-action="hint" data-pid="${p.id}" ${!hintsLeft || grading ? 'disabled' : ''} title="Each hint used lowers credit for this problem by 15%">
          ${hintsLeft ? `RUN DIAGNOSTIC (HINT ${(p.hintsRevealed || 0) + 1}/${p.hints.length})` : 'DIAGNOSTICS EXHAUSTED'}</button>`;
    if (selfGrading && !ui.revealed[p.id]) {
      // FRQ step 1: hints, then reveal.
      h += `<div class="actions">${hintBtn}<button class="btn primary" data-action="reveal" data-pid="${p.id}">REVEAL SOLUTION</button></div>
        <div class="source"><button class="link" data-action="ai-mode" data-pid="${p.id}">Want written feedback instead? Type your answer for AI grading</button> (about 0.2¢)</div>`;
    } else if (selfGrading) {
      // FRQ step 2: solution + checklist, then grade yourself (free).
      h += solutionBlock(p);
      if (p.rubric) h += `<div class="solution"><span class="lbl c">FULL CREDIT NEEDS</span><div class="md">${md(p.rubric)}</div></div>`;
      const pen = p.hintsRevealed ? ` Hints used: ${p.hintsRevealed} (−${p.hintsRevealed * 15}%).` : '';
      h += `<div class="source" style="color:var(--text)">Compare your work with the solution. How did you do?${pen}</div>
        <div class="actions">
          <button class="btn" style="color:var(--green);border-color:rgba(126,224,143,.6)" data-action="self-grade" data-verdict="correct" data-pid="${p.id}">✓ SOLVED</button>
          <button class="btn" style="color:var(--amber);border-color:rgba(245,196,81,.6)" data-action="self-grade" data-verdict="partial" data-pid="${p.id}">◐ PARTLY</button>
          <button class="btn" style="color:var(--red);border-color:rgba(239,91,107,.6)" data-action="self-grade" data-verdict="incorrect" data-pid="${p.id}">✗ MISSED</button>
        </div>`;
    } else if (!done) {
      // MCQ, or FRQ in AI-grading mode.
      h += `<div class="actions">${hintBtn}
        <button class="btn primary" data-action="submit" data-pid="${p.id}" ${grading ? 'disabled' : ''}>${grading ? 'ANALYZING…' : p.kind === 'frq' ? 'SUBMIT FOR AI GRADING' : 'SUBMIT ANALYSIS'}</button>
      </div>`;
      if (p.kind === 'frq') {
        h += `<div class="source"><button class="link" data-action="ai-mode" data-pid="${p.id}">Back to self-grading (free)</button></div>`;
      } else if (opts.allowReveal) {
        h += `<div class="source"><button class="link" data-action="solution" data-pid="${p.id}">${ui.showSolution[p.id] ? 'Hide' : 'Reveal'} the answer without attempting</button></div>`;
      }
    } else {
      const title = a.selfGraded
        ? { correct: 'SELF-GRADED · SOLVED', partial: 'SELF-GRADED · PARTLY', incorrect: 'SELF-GRADED · MISSED' }[a.verdict]
        : { correct: 'CORRECT', partial: 'PARTIAL CREDIT', incorrect: 'INCORRECT' }[a.verdict];
      const penalty = a.hintsUsed ? ` · ${plural(a.hintsUsed, 'hint')} (−${a.hintsUsed * 15}%)` : '';
      h += `<div class="result ${a.verdict}"><div class="verdict"><span>${title}${penalty}</span><span class="sc">${pct(a.score)}</span></div>`;
      if (a.feedback) h += `<div class="md">${md(a.feedback)}</div>`;
      else if (p.kind === 'mcq') {
        h += `<div class="md">${a.verdict === 'correct' ? 'Analysis confirmed. Check the solution to compare reasoning.' : `The correct answer is <strong>${LETTERS[p.correctChoice]}</strong>. Open the solution to see where the reasoning diverges.`}</div>`;
      }
      if (a.misconceptions && a.misconceptions.length) h += `<div class="chips">${a.misconceptions.map((m) => `<span class="chip">${esc(m)}</span>`).join('')}</div>`;
      h += '</div>';
      h += `<div class="actions">
        <button class="btn" data-action="solution" data-pid="${p.id}">${ui.showSolution[p.id] ? 'HIDE SOLUTION' : 'VIEW SOLUTION'}</button>
        ${hintsLeft ? `<button class="btn" data-action="hint" data-pid="${p.id}">VIEW HINT ${(p.hintsRevealed || 0) + 1}</button>` : ''}
        <button class="btn" data-action="retry" data-pid="${p.id}">RETRY</button>
      </div>`;
    }

    if (ui.showSolution[p.id] && !(selfGrading && ui.revealed[p.id])) h += solutionBlock(p);
    return h + '</div>';
  }

  function solutionBlock(p) {
    const finalAns = p.kind === 'mcq' ? `${LETTERS[p.correctChoice]}. ${p.choices[p.correctChoice]}` : p.finalAnswer;
    return `<div class="solution"><span class="lbl c">SOLUTION</span><div class="md">${md(p.solution)}</div>
      ${finalAns ? `<div class="final"><span class="lbl c">FINAL ANSWER</span><div class="md">${md(finalAns)}</div></div>` : ''}</div>`;
  }

  // ---------- HUD ----------
  function greeting() {
    const hr = new Date().getHours();
    const part = hr < 5 ? 'evening' : hr < 12 ? 'morning' : hr < 17 ? 'afternoon' : 'evening';
    const name = S.settings.name || 'operator';
    const lines = [];
    if (!S.subjects.length) lines.push('No subject modules detected. Add one to begin.');
    else if (S.pendingToday > 0) lines.push(`${plural(S.pendingToday, 'challenge')} await${S.pendingToday === 1 ? 's' : ''} analysis.`);
    else if (S.subjects.some((s) => s.todayIds.length)) lines.push("All of today's challenges are resolved. Outstanding work.");
    else if (Object.keys(S.busy).length || S.subjects.some((s) => s.queued)) lines.push('Compiling today’s challenges…');
    else if (!S.subjects.some((s) => s.files.length)) lines.push('Feed me lecture material and I will prepare your challenges.');
    if (S.weakest) lines.push(`<span class="hl">${esc(S.weakest.code)}</span> appears to be your weakest system this week.`);
    const exam = S.subjects.filter((s) => s.daysToExam != null && s.daysToExam >= 0 && s.daysToExam <= 21).sort((a, b) => a.daysToExam - b.daysToExam)[0];
    if (exam) {
      const when = exam.daysToExam === 0 ? 'is today' : exam.daysToExam === 1 ? 'is tomorrow' : `in ${exam.daysToExam} days`;
      lines.push(`${esc(exam.code)} exam ${when}. Midterm drills recommended.`);
    }
    if (S.skipped) lines.push(`${plural(S.skipped, 'unresolved problem')} logged in the archive.`);
    return { title: `Good ${part}, ${esc(name)}.`, body: lines.join(' ') };
  }

  function renderHUD() {
    const anyBusy = Object.keys(S.busy).length > 0;
    const g = greeting();
    let h = `<section class="hero"><button class="reactor-btn" data-action="mode" data-mode="orb" title="Collapse to orb (Esc)" aria-label="Collapse to orb">${reactor(anyBusy)}</button><div><h1>${g.title}</h1><p>${g.body}</p>
      <div class="wave ${anyBusy ? 'on' : ''}"><i></i><i></i><i></i><i></i><i></i></div></div></section>`;

    h += `<div class="label">SUBJECT MODULES</div><div class="modules">`;
    for (const s of S.subjects) {
      const m = s.mastery;
      const exam = s.daysToExam != null && s.daysToExam >= 0 && s.daysToExam <= 30 ? `<span class="exam">T-${s.daysToExam}</span>` : '';
      h += `<button class="mod ${s.status} ${s.id === ui.subjectId ? 'sel' : ''}" data-action="select" data-sid="${s.id}" title="${esc(s.name || s.code)}">
        ${s.busy || (s.queued && !s.todayIds.length) ? '<span class="spin"></span>' : ''}${exam}
        <div class="code">${esc(s.code)}</div>
        <div class="st">${STATUS_TEXT[s.status]}</div>
        <div class="bar"><i style="width:${m == null ? 0 : Math.round(m * 100)}%"></i></div>
        <div class="pct">${m == null ? '--' : pct(m)}</div></button>`;
    }
    h += `<button class="mod add" data-action="add-subject">+ ADD</button></div>`;
    if (ui.addingSubject || !S.subjects.length) h += addSubjectForm();

    if (S.subjects.length) h += missionCard();

    const st = S.streak.days;
    h += `<div class="label">SUIT INTEGRITY · STREAK <b>${plural(st, 'DAY')}</b></div><div class="streak">`;
    const segs = 16;
    const lit = Math.min(st, segs);
    for (let i = 0; i < segs; i++) {
      const cls = i < lit ? 'on' : i === lit && !S.streak.activeToday ? 'today' : '';
      h += `<i class="${cls}"></i>`;
    }
    h += '</div>';

    if (S.subjects.length) h += dropZone();
    view.innerHTML = h;
  }

  function addSubjectForm() {
    return `<div class="box mt"><div class="row">
      <input type="text" id="new-code" data-key="new-code" placeholder="Code (e.g. PHYS 1B)" maxlength="14" style="flex:0 0 42%">
      <input type="text" id="new-name" data-key="new-name" placeholder="Name (optional)" maxlength="60" class="grow">
    </div><div class="row mt"><button class="btn primary grow" data-action="create-subject">INITIALIZE MODULE</button>
    ${S.subjects.length ? '<button class="btn" data-action="cancel-subject">CANCEL</button>' : ''}</div></div>`;
  }

  function missionCard() {
    const s = subj(ui.subjectId);
    if (!s) return '';
    const probs = s.todayIds.map(byId).filter(Boolean);
    let idx = ui.probIdx[s.id];
    if (idx == null || idx >= probs.length) {
      idx = Math.max(0, probs.findIndex((p) => !answered(p)));
      ui.probIdx[s.id] = idx;
    }
    const p = probs[idx];
    const tag = p ? `<span class="tag ${p.difficulty === 'challenging' ? 'challenging' : ''}">${p.difficulty === 'hard' ? 'HARD' : p.difficulty === 'challenging' ? 'CHALLENGE' : 'EXAM-LVL'}</span>` : '';
    let h = `<div class="label" style="margin-top:18px">DAILY CHALLENGES<span class="count">${esc(s.name || '')}</span></div>
      <div class="card"><div class="card-head"><span class="ttl">MISSION · ${esc(s.code)}${p ? ` · #${String(p.number).padStart(3, '0')}` : ''}</span>${tag}</div>`;

    if (probs.length > 1) {
      h += '<div class="ptabs">';
      probs.forEach((q, i) => {
        const st = q.attempts.length && !q.inRetry ? q.status : '';
        h += `<button class="ptab ${i === idx ? 'on' : ''}" data-action="ptab" data-sid="${s.id}" data-i="${i}"><span class="dot ${st}"></span>${i + 1} · ${q.kind.toUpperCase()}</button>`;
      });
      h += '</div>';
    }

    h += '<div class="card-body">';
    const nowBtn = `<button class="btn" data-action="retry-daily" data-how="now" data-sid="${s.id}" title="Skips the batch queue; costs about twice as much">GENERATE NOW · FULL PRICE</button>`;
    if (s.error && !p) {
      h += `<div class="err">${esc(s.error)}</div><div class="actions"><button class="btn" data-action="retry-daily" data-how="batch" data-sid="${s.id}">RETRY · HALF PRICE</button>${nowBtn}</div>`;
    } else if (s.busy) {
      h += `<div class="scan"></div><div class="empty">${esc(s.busy)} for ${esc(s.code)}… This can take a minute.</div>`;
    } else if (!p && s.queued) {
      h += `<div class="scan"></div><div class="empty"><div class="big">Compiling at half price.</div>Today's ${esc(s.code)} challenges are in the batch queue, which usually takes a few minutes (occasionally up to an hour). Tip: leave JARVIS running in the evening and tomorrow's set will be ready when you wake up.</div><div class="actions">${nowBtn}</div>`;
    } else if (p) {
      h += problemCard(p);
      if (probs.some((q) => !q.attempts.length)) {
        h += `<div class="source"><button class="link" data-action="replace-daily" data-sid="${s.id}">Problem looks wrong or too easy? Replace today's set</button> (about 5¢)</div>`;
      }
      if (s.files.some((f) => f.method === 'pdf-text')) {
        h += `<div class="source" style="color:var(--amber)">Some ${esc(s.code)} notes were read as typed text only (handwriting missed). Re-drop those files to read everything.</div>`;
      }
    } else if (!s.files.length) {
      h += `<div class="empty"><div class="big">No data banks for ${esc(s.code)}.</div>Drop lecture notes, slides, or textbook pages below and I will build today's challenges from them.</div>`;
    } else if (!S.settings.hasKey) {
      h += `<div class="empty"><div class="big">API key required.</div>Add your Anthropic API key in <button class="link" data-action="tab" data-tab="config">CONFIG</button> to generate challenges.</div>`;
    } else {
      h += `<div class="empty">Standing by.</div><div class="actions"><button class="btn" data-action="retry-daily" data-how="batch" data-sid="${s.id}">QUEUE · HALF PRICE</button>${nowBtn}</div>`;
    }
    return h + '</div></div>';
  }

  function dropZone() {
    const route = ui.routeSubjectId && subj(ui.routeSubjectId) ? ui.routeSubjectId : ui.subjectId;
    const ingest = Object.entries(S.busy).filter(([k]) => k.startsWith('ingest:')).map(([, v]) => `<div>${esc(v)}…</div>`).join('');
    return `<div class="drop" id="drop" data-action="browse" role="button" tabindex="0">
      <svg viewBox="0 0 40 40" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 26V6M12 13l8-8 8 8M6 24v9h28v-9"/></svg>
      <div class="t1">Drop notes or textbook pages</div>
      <div class="t2">FEED THE MAINFRAME · PDF · PNG · JPG · PPTX · DOCX · TXT</div>
      <div class="route" data-stop="1">ROUTING TO ▸ <select id="route" data-stop="1">${S.subjects.map((s) => `<option value="${s.id}" ${s.id === route ? 'selected' : ''}>${esc(s.code)}</option>`).join('')}</select></div>
      ${ingest ? `<div class="ingest">${ingest}</div>` : ''}
    </div>`;
  }

  // ---------- ARCHIVE ----------
  function archiveList() {
    const f = ui.archive;
    return S.problems.filter((p) => {
      if (f.subject !== 'all' && p.subjectId !== f.subject) return false;
      if (f.source !== 'all' && p.source !== f.source) return false;
      const st = statusOf(p);
      if (f.result === 'review') return st === 'incorrect' || st === 'partial' || st === 'skipped';
      if (f.result !== 'all' && st !== f.result) return false;
      return true;
    }).sort((a, b) => b.date.localeCompare(a.date) || b.number - a.number);
  }

  function renderArchive() {
    const f = ui.archive;
    const list = archiveList();
    let h = `<div class="label">PROBLEM ARCHIVE<span class="count">${plural(list.length, 'RECORD')}</span></div>
      <div class="filters">
        <select data-filter="subject"><option value="all">All subjects</option>${S.subjects.map((s) => `<option value="${s.id}" ${f.subject === s.id ? 'selected' : ''}>${esc(s.code)}</option>`).join('')}</select>
        <select data-filter="result">${[['all', 'All results'], ['review', 'Needs review'], ['incorrect', 'Incorrect'], ['partial', 'Partial'], ['skipped', 'Skipped'], ['new', 'Open (today)'], ['correct', 'Correct']].map(([v, l]) => `<option value="${v}" ${f.result === v ? 'selected' : ''}>${l}</option>`).join('')}</select>
        <select data-filter="source">${[['all', 'All types'], ['daily', 'Daily'], ['practice', 'Midterm practice']].map(([v, l]) => `<option value="${v}" ${f.source === v ? 'selected' : ''}>${l}</option>`).join('')}</select>
      </div>
      <div class="row mt"><button class="btn sm grow" data-action="export" data-format="md" ${list.length ? '' : 'disabled'}>EXPORT MARKDOWN</button><button class="btn sm grow" data-action="export" data-format="pdf" ${list.length ? '' : 'disabled'}>EXPORT PDF</button></div>`;
    if (!list.length) {
      h += `<div class="empty mt">${S.problems.length ? 'No records match this filter.' : 'The archive is empty. Daily challenges and practice problems are logged here with full solutions.'}</div>`;
    }
    let day = null;
    for (const p of list) {
      if (p.date !== day) { day = p.date; h += `<div class="day">${fmtDay(day)}</div>`; }
      const s = subj(p.subjectId);
      const st = statusOf(p);
      const open = f.open.has(p.id);
      h += `<div class="item"><button class="item-head" data-action="toggle-item" data-pid="${p.id}">
        <span class="num">#${String(p.number).padStart(3, '0')}</span>
        <span class="meta">${esc(s ? s.code : '?')} · ${p.kind.toUpperCase()}${p.source === 'practice' ? ' · SIM' : ''} <span>· ${esc(p.topic)}</span></span>
        <span class="status ${st}">${STATUS_LABEL[st]}${p.attempts.length ? ' ' + pct(last(p).score) : ''}</span></button>
        ${open ? `<div class="item-body">${problemCard(p, { allowReveal: true })}</div>` : ''}</div>`;
    }
    view.innerHTML = h;
  }

  // ---------- EXAM ----------
  function renderExam() {
    if (!S.subjects.length) {
      view.innerHTML = `<div class="label">MIDTERM PROTOCOL</div><div class="empty">Add a subject module on the HUD first.</div>`;
      return;
    }
    if (ui.practice.setId && S.practiceSets.some((x) => x.id === ui.practice.setId)) return renderPractice();
    ui.practice.setId = null;
    if (!subj(ui.exam.subjectId)) ui.exam.subjectId = ui.subjectId || S.subjects[0].id;
    const s = subj(ui.exam.subjectId);
    const busyKey = `practice:${s.id}`;
    const generating = S.busy[busyKey];

    let h = `<div class="label">MIDTERM PROTOCOL</div><div class="seg" style="flex-wrap:wrap">${S.subjects.map((x) => `<button class="${x.id === s.id ? 'on' : ''}" data-action="exam-subject" data-sid="${x.id}">${esc(x.code)}</button>`).join('')}</div>`;

    const d = s.daysToExam;
    let n = '--', unit = 'EXAM DATE NOT SET', cls = '';
    if (d != null) {
      if (d < 0) { n = '✓'; unit = 'EXAM COMPLETE'; }
      else if (d === 0) { n = 'T-0'; unit = 'EXAM IS TODAY. GOOD LUCK.'; cls = 'crit'; }
      else { n = `T-${String(d).padStart(2, '0')}`; unit = d === 1 ? 'DAY TO EXAM' : 'DAYS TO EXAM'; cls = d <= 3 ? 'crit' : d <= 7 ? 'warn' : ''; }
    }
    h += `<div class="label">COUNTDOWN</div><div class="countdown"><span class="n ${cls}">${n}</span><span class="u">${unit}</span></div>
      <div class="row mt"><input type="date" id="exam-date" value="${s.examDate || ''}" min="${S.today}"><button class="btn sm" data-action="clear-exam" ${s.examDate ? '' : 'disabled'}>CLEAR</button></div>`;

    const cov = new Set(s.examFileIds || []);
    h += `<div class="label">EXAM COVERAGE<span class="count">${cov.size ? `${cov.size}/${s.files.length} SELECTED` : 'ALL FILES'}</span></div>`;
    if (!s.files.length) h += `<div class="empty">No files uploaded for ${esc(s.code)} yet. Use the drop zone on the HUD.</div>`;
    else {
      h += '<div class="files">';
      for (const f of s.files) {
        h += `<label class="file"><input type="checkbox" data-action="cover" data-fid="${f.id}" ${cov.has(f.id) ? 'checked' : ''}>
          <span class="nm" title="${esc(f.name)}">${esc(f.name)}</span>
          ${f.method === 'pdf-text' ? `<span class="sz" style="color:var(--amber)" title="Only the typed text was read; handwriting and annotations were missed.${f.hasOriginal ? ' Click ↻ to re-read it.' : ' Drop the file on JARVIS again to re-read it.'}">TYPED ONLY</span>` : `<span class="sz">${Math.max(1, Math.round(f.chars / 1000))}k chars</span>`}
          ${f.hasOriginal ? `<button class="x" data-action="rescan-file" data-fid="${f.id}" title="Re-read this file (handwriting, figures)">↻</button>` : ''}
          <button class="x" data-action="delete-file" data-fid="${f.id}" title="Remove file">×</button></label>`;
      }
      h += '</div><div class="source">Check the files your exam covers. With nothing checked, practice draws on every file.</div>';
    }

    h += `<div class="label">EXAM SIMULATION</div><div class="row"><div class="seg">${[5, 10, 15].map((k) => `<button class="${ui.exam.size === k ? 'on' : ''}" data-action="exam-size" data-n="${k}">${k} Q</button>`).join('')}</div>
      <button class="btn primary grow" data-action="gen-practice" ${generating || !s.files.length || !S.settings.hasKey ? 'disabled' : ''}>${generating ? 'COMPILING…' : 'GENERATE SET'}</button></div>
      <div class="source">Mix of MCQ and FRQ at exam difficulty, weighted toward your weak topics.${S.settings.hasKey ? '' : ' Requires an API key (CONFIG).'}</div>`;
    if (generating) h += `<div class="scan mt"></div><div class="empty">${esc(generating)}… larger sets can take a couple of minutes.</div>`;

    const sets = S.practiceSets.filter((x) => x.subjectId === s.id).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    if (sets.length) {
      h += '<div class="label">PRACTICE SETS</div><div class="sets">';
      for (const set of sets) {
        const ps = set.problemIds.map(byId).filter(Boolean);
        const done = ps.filter((p) => p.attempts.length);
        const avg = done.length ? done.reduce((a, p) => a + last(p).score, 0) / done.length : null;
        h += `<div class="set"><div class="info">${new Date(set.createdAt).toLocaleDateString('en-US', { month: 'short', day: 'numeric' }).toUpperCase()} · ${set.size} Q
          <span>${done.length}/${ps.length} attempted${avg != null ? ` · avg ${pct(avg)}` : ''}</span></div>
          <button class="btn sm" data-action="open-set" data-set="${set.id}">${done.length && done.length < ps.length ? 'RESUME' : 'OPEN'}</button>
          <button class="x" data-action="delete-set" data-set="${set.id}" title="Delete set">×</button></div>`;
      }
      h += '</div>';
    }
    view.innerHTML = h;
  }

  function renderPractice() {
    const set = S.practiceSets.find((x) => x.id === ui.practice.setId);
    const s = subj(set.subjectId);
    const ps = set.problemIds.map(byId).filter(Boolean);
    const i = Math.min(ui.practice.idx, ps.length - 1);
    const p = ps[i];
    const done = ps.filter((q) => q.attempts.length);
    const avg = done.length ? done.reduce((a, q) => a + last(q).score, 0) / done.length : null;
    let h = `<div class="row" style="justify-content:space-between"><button class="btn sm" data-action="close-set">◂ BACK</button>
      <span class="count">${done.length}/${ps.length} DONE${avg != null ? ` · ${pct(avg)}` : ''}</span></div>
      <div class="qnav">${ps.map((q, k) => `<button class="${k === i ? 'on' : ''} ${q.attempts.length && !q.inRetry ? q.status : ''}" data-action="goto-q" data-i="${k}">${k + 1}</button>`).join('')}</div>
      <div class="card"><div class="card-head"><span class="ttl">EXAM SIM · ${esc(s.code)} · Q${i + 1}/${ps.length} · ${p.kind.toUpperCase()}</span><span class="tag">${esc(p.topic.toUpperCase().slice(0, 18))}</span></div>
      <div class="card-body">${problemCard(p)}</div></div>
      <div class="row mt"><button class="btn grow" data-action="goto-q" data-i="${i - 1}" ${i === 0 ? 'disabled' : ''}>◂ PREV</button>
      <button class="btn grow" data-action="goto-q" data-i="${i + 1}" ${i === ps.length - 1 ? 'disabled' : ''}>NEXT ▸</button></div>`;
    view.innerHTML = h;
  }

  // ---------- CONFIG ----------
  function renderConfig() {
    const st = S.settings;
    const needsSetup = !st.name || !st.hasKey;
    let h = '';
    if (needsSetup) {
      h += `<div class="box welcome"><h2>JARVIS INITIALIZATION</h2><p>Two things before we begin: what I should call you, and an Anthropic API key so I can write and grade your problems.</p></div>`;
    }
    h += `<div class="label">IDENTITY</div><div class="row"><input type="text" id="cfg-name" data-key="cfg-name" placeholder="Your name" maxlength="40" value="${esc(st.name)}"><button class="btn" data-action="save-name">SAVE</button></div>`;

    h += `<div class="label">API KEY ${st.hasKey ? `<span class="ok">● LINKED ${esc(st.keyHint)}</span>` : ''}</div>
      ${st.keyUnreadable ? '<div class="err">macOS would not hand JARVIS your saved key (this can happen after an update). Paste your key below once more and click LINK; it won\'t happen again.</div>' : ''}
      <div class="box"><ol>
        <li>Open the <button class="link" data-action="ext" data-url="https://console.anthropic.com/settings/keys">Anthropic Console → API Keys</button> and sign up or log in.</li>
        <li>Add a few dollars of credit under <button class="link" data-action="ext" data-url="https://console.anthropic.com/settings/billing">Billing</button>. Usage is pay-as-you-go.</li>
        <li>Click <b>Create Key</b>, copy it (starts with <code>sk-ant-</code>), and paste it below.</li>
      </ol>
      <div class="row"><input type="password" id="cfg-key" data-key="cfg-key" placeholder="${st.hasKey ? 'Paste a new key to replace' : 'sk-ant-…'}" autocomplete="off"><button class="btn primary" data-action="save-key">LINK</button></div>
      <div class="row mt"><button class="btn sm" data-action="test-key" ${st.hasKey ? '' : 'disabled'}>TEST CONNECTION</button><button class="btn sm danger" data-action="clear-key" ${st.hasKey ? '' : 'disabled'}>REMOVE KEY</button></div>
      <p class="mt" style="margin-bottom:0">The key is stored only on this Mac${st.encrypted ? ', encrypted with the macOS keychain' : ''}.</p></div>`;

    const cap = st.monthlyBudget;
    const spent = S.spend.cost;
    const frac = cap > 0 ? Math.min(1, spent / cap) : 0;
    const barColor = frac >= 1 ? 'var(--red)' : frac >= 0.8 ? 'var(--amber)' : 'var(--cyan)';
    const money = (x) => (x > 0 && x < 0.01 ? '<$0.01' : `$${x.toFixed(2)}`);
    h += `<div class="label">POWER CONSUMPTION<span class="count">${plural(S.spend.calls, 'REQUEST')} THIS MONTH</span></div>
      <div class="box"><div class="row" style="justify-content:space-between;align-items:baseline">
        <span style="font-size:18px;font-weight:700;color:${barColor}">${money(spent)}</span>
        <span class="count">${cap > 0 ? `OF $${cap.toFixed(2)} CAP` : 'NO CAP'}</span></div>
        ${Object.keys(S.spend.byPurpose).length ? `<div class="count" style="margin-top:4px">${[['problems', 'WRITING PROBLEMS'], ['grading', 'GRADING'], ['reading', 'READING FILES']]
          .filter(([k]) => S.spend.byPurpose[k]).map(([k, l]) => `${l} ${money(S.spend.byPurpose[k])}`).join(' · ')}</div>` : ''}
        ${cap > 0 ? `<div class="streak" style="margin:8px 0 10px"><i style="flex:none;width:${Math.round(frac * 100)}%;background:${barColor};box-shadow:0 0 8px ${barColor}"></i><i style="flex:1"></i></div>` : '<div class="mt"></div>'}
        <div class="row"><span class="count grow" title="Set 0 for no cap">MONTHLY CAP ($)</span>
          <input type="text" id="cfg-budget" data-key="cfg-budget" inputmode="decimal" value="${cap}" style="width:72px;text-align:right">
          <button class="btn sm" data-action="save-budget">SET</button></div>
        <p class="mt" style="margin-bottom:0">Costs are computed from the token counts of every API request. When the cap is reached, JARVIS stops making requests until next month. MCQ checking never costs anything.${S.spend.lastMonth ? ` Last month: ${money(S.spend.lastMonth)}.` : ''}</p></div>`;

    h += `<div class="label">AI CORE</div><div class="box">`;
    for (const m of st.models) {
      h += `<label class="opt"><input type="radio" name="model" data-action="model" value="${m.id}" ${st.model === m.id ? 'checked' : ''}><div><div>${esc(m.label)}</div><div class="sub">${esc(m.note)}</div></div></label>`;
    }
    h += `<p class="mt" style="margin-bottom:0">This model writes your problems. Daily sets go through Anthropic's half-price batch queue: from 7 pm JARVIS prepares tomorrow's set so it's ready by morning. FRQ grading (checked against the answer key) and image reading always use Haiku 5.5. Estimates assume 3 subjects plus a few exam simulations.</p></div>`;

    h += `<div class="label">SUBJECT MODULES</div>`;
    if (!S.subjects.length) h += `<div class="empty">None yet.</div>`;
    for (const s of S.subjects) {
      h += `<div class="box"><div class="row"><input type="text" data-key="code-${s.id}" id="code-${s.id}" value="${esc(s.code)}" maxlength="14" style="flex:0 0 34%">
        <input type="text" data-key="name-${s.id}" id="name-${s.id}" value="${esc(s.name)}" placeholder="Name" maxlength="60" class="grow"></div>
        <div class="row mt"><span class="count grow">${plural(s.files.length, 'FILE')} · ${plural(S.problems.filter((p) => p.subjectId === s.id).length, 'PROBLEM')}</span>
        <button class="btn sm" data-action="save-subject" data-sid="${s.id}">SAVE</button><button class="btn sm danger" data-action="delete-subject" data-sid="${s.id}">DELETE</button></div></div>`;
    }
    h += ui.addingSubject ? addSubjectForm() : `<button class="btn" data-action="add-subject" style="width:100%">+ ADD SUBJECT</button>`;

    h += `<div class="label">CONTROLS</div><div class="box"><p><span class="kbd">${esc(st.hotkey)}</span> toggles between the panel and the orb. <span class="kbd">Esc</span> collapses to the orb. The menu-bar ring icon can expand, hide completely, reset position, or quit. Drag the panel by its title bar.</p>
      ${loginToggle(st.login)}
      <button class="btn sm" data-action="open-data">OPEN DATA FOLDER</button></div>`;
    view.innerHTML = h;
  }

  function loginToggle(login) {
    if (!login || !login.supported) {
      return '<p class="sub" style="color:var(--muted)">Launch at login is available in the installed JARVIS.app (not when run with npm start).</p>';
    }
    let note = '';
    if (login.enabled && login.status === 'requires-approval') {
      note = '<p style="color:var(--amber)">macOS needs your OK: System Settings → General → Login Items → allow JARVIS.</p>';
    }
    return `<label class="opt" style="padding-left:0"><input type="checkbox" data-action="login" ${login.enabled ? 'checked' : ''}>
      <div><div>Launch at login</div><div class="sub">Keeps JARVIS running so tomorrow's set is prepared overnight.</div></div></label>${note}`;
  }

  // ---------- render ----------
  function render() {
    if (!S) return;
    if (!subj(ui.subjectId)) {
      const open = S.subjects.find((s) => s.todayIds.some((id) => { const p = byId(id); return p && !p.attempts.length; }));
      ui.subjectId = (open || S.subjects[0] || {}).id || null;
    }
    if (ui.firstRender) {
      ui.firstRender = false;
      if (!S.settings.name || !S.settings.hasKey) ui.tab = 'config';
    }
    document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t.dataset.tab === ui.tab));

    // Preserve focus, caret, and scroll across re-renders.
    const active = document.activeElement;
    const focusKey = active && active.dataset ? active.dataset.key : null;
    const sel = focusKey ? [active.selectionStart, active.selectionEnd] : null;
    const values = {};
    view.querySelectorAll('[data-key]').forEach((el) => { values[el.dataset.key] = el.value; });
    const scroll = view.scrollTop;

    ({ hud: renderHUD, archive: renderArchive, exam: renderExam, config: renderConfig }[ui.tab])();

    view.querySelectorAll('[data-key]').forEach((el) => {
      if (el.type !== 'password' && el.dataset.key in values && !el.dataset.key.startsWith('frq-')) el.value = values[el.dataset.key];
      if (el.type === 'password' && values[el.dataset.key]) el.value = values[el.dataset.key];
    });
    view.scrollTop = scroll;
    if (focusKey) {
      const el = view.querySelector(`[data-key="${CSS.escape(focusKey)}"]`);
      if (el) { el.focus(); try { el.setSelectionRange(sel[0], sel[1]); } catch (_) {} }
    }

    const badge = document.getElementById('orb-badge');
    badge.hidden = !S.pendingToday;
    badge.textContent = S.pendingToday;
  }

  // ---------- actions ----------
  const actions = {
    tab: (el) => { ui.tab = el.dataset.tab; if (ui.tab !== 'exam') ui.practice.setId = null; view.scrollTop = 0; render(); },
    mode: (el) => api.setMode(el.dataset.mode),
    select: (el) => { ui.subjectId = el.dataset.sid; ui.routeSubjectId = null; render(); },
    'add-subject': () => { ui.addingSubject = true; render(); const c = document.getElementById('new-code'); if (c) c.focus(); },
    'cancel-subject': () => { ui.addingSubject = false; render(); },
    'create-subject': async () => {
      const code = document.getElementById('new-code').value;
      const name = document.getElementById('new-name').value;
      const id = await run(() => api.addSubject({ code, name }));
      if (id) {
        ui.addingSubject = false; ui.subjectId = id;
        document.getElementById('new-code').value = ''; document.getElementById('new-name').value = '';
        await refresh();
      }
    },
    ptab: (el) => { ui.probIdx[el.dataset.sid] = +el.dataset.i; render(); },
    choose: (el) => { const d = (ui.drafts[el.dataset.pid] ||= {}); d.choice = +el.dataset.i; render(); },
    hint: (el) => run(() => api.hint(el.dataset.pid)),
    submit: async (el) => {
      const id = el.dataset.pid;
      const p = byId(id);
      const d = ui.drafts[id] || {};
      const answer = p.kind === 'mcq' ? d.choice : d.text;
      if (p.kind === 'mcq' && answer == null) return toast('Select an answer first.', 'warn');
      if (p.kind === 'frq' && !(answer || '').trim()) return toast('Write your analysis first.', 'warn');
      const ok = await run(() => api.submit(id, answer));
      if (ok) {
        delete ui.drafts[id];
        const a = last(byId(id) || p);
        if (a && a.verdict === 'correct') toast('Analysis verified. Well done.', 'success', 3000);
      }
    },
    solution: (el) => { ui.showSolution[el.dataset.pid] = !ui.showSolution[el.dataset.pid]; render(); },
    retry: (el) => {
      const id = el.dataset.pid;
      ui.showSolution[id] = false; ui.revealed[id] = false; ui.aiMode[id] = false;
      delete ui.drafts[id];
      run(() => api.retry(id));
    },
    reveal: (el) => { ui.revealed[el.dataset.pid] = true; render(); },
    'ai-mode': (el) => { ui.aiMode[el.dataset.pid] = !ui.aiMode[el.dataset.pid]; render(); },
    'self-grade': async (el) => {
      const id = el.dataset.pid;
      const ok = await run(() => api.selfGrade(id, el.dataset.verdict));
      if (ok) { ui.revealed[id] = false; ui.showSolution[id] = true; }
      render();
    },
    'retry-daily': (el) => run(() => api.retryDaily(el.dataset.sid, el.dataset.how || 'batch')),
    browse: async () => {
      const paths = await run(() => api.pickFiles());
      if (paths && paths.length) ingest(paths);
    },
    'toggle-item': (el) => { const o = ui.archive.open; o.has(el.dataset.pid) ? o.delete(el.dataset.pid) : o.add(el.dataset.pid); render(); },
    export: async (el) => {
      const ids = archiveList().map((p) => p.id);
      const file = await run(() => api.exportProblems(ids, el.dataset.format));
      if (file) toast(`Exported to ${file}`, 'success');
    },
    'exam-subject': (el) => { ui.exam.subjectId = el.dataset.sid; render(); },
    'exam-size': (el) => { ui.exam.size = +el.dataset.n; render(); },
    'clear-exam': () => run(() => api.updateSubject(ui.exam.subjectId, { examDate: null })),
    'delete-file': async (el) => {
      const s = subj(ui.exam.subjectId);
      const f = s && s.files.find((x) => x.id === el.dataset.fid);
      if (f && confirm(`Remove ${f.name} from ${s.code}? Problems already generated are kept.`)) run(() => api.deleteFile(f.id));
    },
    'replace-daily': (el) => {
      const s = subj(el.dataset.sid);
      if (confirm(`Replace today's unanswered ${s.code} problems with a new set? Problems you've already answered stay in the archive.`)) {
        run(() => api.replaceDaily(s.id));
      }
    },
    'rescan-file': async (el) => {
      const ok = await run(() => api.rescanFile(el.dataset.fid));
      if (ok) toast('File re-read.', 'success', 3000);
    },
    'gen-practice': async () => {
      const sid = ui.exam.subjectId;
      const setId = await run(() => api.generatePractice(sid, ui.exam.size));
      if (setId) { ui.practice = { setId, idx: 0 }; ui.tab = 'exam'; await refresh(); toast('Exam simulation ready.', 'success', 3000); }
    },
    'open-set': (el) => { const set = S.practiceSets.find((x) => x.id === el.dataset.set); const ps = set.problemIds.map(byId).filter(Boolean); ui.practice = { setId: set.id, idx: Math.max(0, ps.findIndex((p) => !p.attempts.length)) }; view.scrollTop = 0; render(); },
    'close-set': () => { ui.practice.setId = null; render(); },
    'delete-set': (el) => { if (confirm('Delete this practice set and its problems from the archive?')) run(() => api.deletePractice(el.dataset.set)); },
    'goto-q': (el) => { ui.practice.idx = +el.dataset.i; view.scrollTop = 0; render(); },
    'save-name': () => run(() => api.saveSettings({ name: document.getElementById('cfg-name').value }), 'Identity updated.'),
    'save-key': async () => {
      const input = document.getElementById('cfg-key');
      const key = input.value.trim();
      if (!key) return toast('Paste your API key first.', 'warn');
      if (!key.startsWith('sk-ant-')) toast('That does not look like an Anthropic key (sk-ant-…). Saving anyway.', 'warn');
      const ok = await run(() => api.saveSettings({ apiKey: key }));
      if (ok) {
        input.value = '';
        const nameVal = document.getElementById('cfg-name').value.trim();
        if (nameVal && nameVal !== S.settings.name) await api.saveSettings({ name: nameVal });
        await run(() => api.testKey(), 'API key linked and verified.');
      }
    },
    'save-budget': () => {
      const v = document.getElementById('cfg-budget').value.replace(/[$\s]/g, '');
      run(() => api.saveSettings({ monthlyBudget: v === '' ? 0 : v }), 'Monthly cap updated.');
    },
    'test-key': () => run(() => api.testKey(), 'Connection nominal. Key verified.'),
    'clear-key': () => { if (confirm('Remove the stored API key?')) run(() => api.clearKey()); },
    'save-subject': (el) => {
      const id = el.dataset.sid;
      run(() => api.updateSubject(id, { code: document.getElementById(`code-${id}`).value, name: document.getElementById(`name-${id}`).value }), 'Module updated.');
    },
    'delete-subject': (el) => {
      const s = subj(el.dataset.sid);
      if (confirm(`Delete ${s.code}? This permanently removes its files, problems, and history.`)) run(() => api.deleteSubject(s.id));
    },
    'open-data': () => api.openData(),
    ext: (el) => api.openExternal(el.dataset.url),
  };

  document.addEventListener('click', (e) => {
    if (e.target.closest('[data-stop]')) return;
    const el = e.target.closest('[data-action]');
    if (!el || el.disabled) return;
    if (['cover', 'model', 'login'].includes(el.dataset.action)) return; // handled on change
    e.preventDefault();
    const fn = actions[el.dataset.action];
    if (fn) fn(el);
  });

  document.addEventListener('input', (e) => {
    const el = e.target;
    if (el.classList.contains('frq')) (ui.drafts[el.dataset.pid] ||= {}).text = el.value;
  });

  document.addEventListener('change', (e) => {
    const el = e.target;
    if (el.id === 'route') { ui.routeSubjectId = el.value; return; }
    if (el.dataset.filter) { ui.archive[el.dataset.filter] = el.value; render(); return; }
    if (el.id === 'exam-date') { run(() => api.updateSubject(ui.exam.subjectId, { examDate: el.value || null })); return; }
    if (el.dataset.action === 'cover') {
      const s = subj(ui.exam.subjectId);
      const set = new Set(s.examFileIds || []);
      el.checked ? set.add(el.dataset.fid) : set.delete(el.dataset.fid);
      run(() => api.updateSubject(s.id, { examFileIds: [...set] }));
      return;
    }
    if (el.dataset.action === 'login') {
      run(() => api.saveSettings({ openAtLogin: el.checked }), el.checked ? 'JARVIS will launch at login.' : 'Launch at login disabled.');
      return;
    }
    if (el.dataset.action === 'model') {
      run(() => api.saveSettings({ model: el.value }), 'AI core switched.');
      const cap = S.settings.monthlyBudget;
      if (el.value !== 'claude-haiku-5-5' && cap > 0 && cap < 8) {
        toast(`Heads up: this model typically costs more than your $${cap.toFixed(2)} monthly cap, so JARVIS may pause partway through the month.`, 'warn', 9000);
      }
    }
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { api.setMode('orb'); return; }
    const t = e.target;
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && t.classList && t.classList.contains('frq')) {
      e.preventDefault();
      actions.submit(t);
      return;
    }
    if (e.key === 'Enter' && (t.id === 'new-code' || t.id === 'new-name')) actions['create-subject']();
    if (e.key === 'Enter' && t.id === 'cfg-key') actions['save-key']();
    if (e.key === 'Enter' && t.id === 'cfg-name') actions['save-name']();
    if (e.key === 'Enter' && t.id === 'cfg-budget') actions['save-budget']();
    if ((e.key === 'Enter' || e.key === ' ') && t.id === 'drop') { e.preventDefault(); actions.browse(); }
  });

  // ---------- drag & drop ----------
  async function ingest(paths) {
    const sid = (ui.routeSubjectId && subj(ui.routeSubjectId)) ? ui.routeSubjectId : ui.subjectId;
    if (!sid) return toast('Add a subject module first.', 'warn');
    const s = subj(sid);
    const r = await run(() => api.ingestFiles(sid, paths));
    if (!r) return;
    if (r.done.length) toast(`${s.code}: ingested ${r.done.join(', ')}`, 'success');
    for (const f of r.failed) toast(`${f.name}: ${f.error}`, 'error', 9000);
  }
  let dragDepth = 0;
  document.addEventListener('dragenter', (e) => { e.preventDefault(); dragDepth++; const d = document.getElementById('drop'); if (d) d.classList.add('over'); });
  document.addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; const d = document.getElementById('drop'); if (d) d.classList.remove('over'); } });
  document.addEventListener('dragover', (e) => e.preventDefault());
  document.addEventListener('drop', (e) => {
    e.preventDefault();
    dragDepth = 0;
    const d = document.getElementById('drop');
    if (d) d.classList.remove('over');
    const files = [...(e.dataTransfer.files || [])];
    if (!files.length) return;
    if (ui.tab !== 'hud') { ui.tab = 'hud'; render(); }
    const paths = files.map((f) => api.pathForFile(f)).filter(Boolean);
    const bad = paths.filter((p) => !S.supported.some((ext) => p.toLowerCase().endsWith(ext)));
    if (bad.length) toast(`Unsupported: ${bad.map((p) => p.split('/').pop()).join(', ')}`, 'warn');
    const good = paths.filter((p) => !bad.includes(p));
    if (good.length) ingest(good);
  });

  // ---------- orb: click to expand, drag to move ----------
  const orb = document.getElementById('orb');
  const orbWrap = document.getElementById('orb-wrap');
  document.getElementById('orb-close').addEventListener('click', (e) => {
    e.stopPropagation();
    api.setMode('hidden'); // keeps running in the menu bar so overnight sets still get prepared
  });
  let orbDragging = false;
  let moveQueued = false;
  orb.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    orbDragging = true;
    orb.setPointerCapture(e.pointerId); // keep receiving moves after the cursor leaves the orb
    orb.classList.add('dragging');
    orbWrap.classList.add('dragging');
    api.orbDragStart();
  });
  orb.addEventListener('pointermove', () => {
    if (!orbDragging || moveQueued) return;
    moveQueued = true;
    requestAnimationFrame(() => { moveQueued = false; if (orbDragging) api.orbDragMove(); });
  });
  const endOrbDrag = () => {
    if (!orbDragging) return;
    orbDragging = false;
    orb.classList.remove('dragging');
    orbWrap.classList.remove('dragging');
    api.orbDragEnd();
  };
  orb.addEventListener('pointerup', endOrbDrag);
  orb.addEventListener('pointercancel', endOrbDrag);
  orb.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); api.setMode('expanded'); }
  });
  function applyMode(m) {
    if (m === 'orb' || m === 'expanded') document.body.className = m;
  }

  // ---------- boot ----------
  async function refresh() { S = await api.getState(); applyMode(S.mode); render(); }
  api.onState((s) => { S = s; render(); });
  api.onMode(applyMode);
  api.onToast((t) => toast(t.message, t.kind));
  tickClock();
  setInterval(tickClock, 15000);
  refresh();
})();
