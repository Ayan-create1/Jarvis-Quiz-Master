// All Claude API calls: problem generation, FRQ grading, and file transcription.
const Anthropic = require('@anthropic-ai/sdk');

// Prices in USD per million tokens. cacheRead/cacheWrite are multipliers of the input price.
// Estimates: 3 subjects, daily sets via half-price batches, Haiku grading, a few exam simulations.
const MODELS = {
  'claude-sonnet-5-5': { label: 'Claude Sonnet 5.5', note: 'Recommended (default): about $3–4/month for 3 subjects', fallback: true, price: { in: 2, out: 10, cacheWrite: 1.25, cacheRead: 0.05 } },
  'claude-haiku-5-5': { label: 'Claude Haiku 5.5', note: 'Economy: under $1/month; simpler problems', fallback: false, price: { in: 0.10, out: 0.50, cacheWrite: 1.25, cacheRead: 0.1 } },
  'claude-opus-5-5': { label: 'Claude Opus 5.5', note: 'Best problems: about $7–9/month', fallback: true, price: { in: 4, out: 20, cacheWrite: 1.25, cacheRead: 0.05 } },
};
const DEFAULT_MODEL = 'claude-sonnet-5-5';
// Grading against an answer key and transcribing images are mechanical; the cheap model does them well.
const UTILITY_MODEL = 'claude-haiku-5-5';
// Used if a request is served by a model not listed above (e.g. a refusal fallback): price conservatively.
const UNKNOWN_PRICE = { in: 5, out: 25, cacheWrite: 1.25, cacheRead: 0.1 };

function costOf(model, usage, { batch = false } = {}) {
  const p = (MODELS[model] && MODELS[model].price) || UNKNOWN_PRICE;
  const inTok = usage.input_tokens || 0;
  const outTok = usage.output_tokens || 0;
  const cw = usage.cache_creation_input_tokens || 0;
  const cr = usage.cache_read_input_tokens || 0;
  const full = (inTok * p.in + cw * p.in * p.cacheWrite + cr * p.in * p.cacheRead + outTok * p.out) / 1e6;
  return batch ? full / 2 : full; // Message Batches are billed at 50%
}

// Notes sent per request, newest material first: ~12k tokens for daily sets, ~20k for exam simulations.
const NOTES_BUDGET_CHARS = { daily: 48_000, practice: 80_000 };
// Medium effort leaves room to solve and verify each problem before committing to an answer key.
const EFFORT = { daily: 'medium', practice: 'medium' };

// Field order matters: structured output is generated top to bottom. The model plans the problem,
// writes it, SOLVES it, and only then builds MCQ choices around the verified answer.
const PROBLEM_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['problems'],
  properties: {
    problems: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['kind', 'topic', 'concepts', 'builds_on', 'closest_material_example', 'how_it_differs', 'difficulty',
          'prompt', 'solution', 'final_answer', 'choices', 'correct_choice', 'answer_check', 'rubric', 'hints', 'source'],
        properties: {
          kind: { type: 'string', enum: ['mcq', 'frq'] },
          topic: { type: 'string', description: 'Short topic label, 2-5 words, reused consistently across problems.' },
          concepts: { type: 'array', items: { type: 'string' }, description: 'The 2+ concepts the problem combines.' },
          builds_on: { type: 'string', description: 'The earlier concept (from an older source or previous problem) this problem connects to the newer material, and how.' },
          closest_material_example: { type: 'string', description: 'The worked example or exercise in the materials most similar to this problem (quote its setup briefly), or "none".' },
          how_it_differs: { type: 'string', description: 'What this problem tests that the closest example does not: a different function/setup AND a different reasoning step. Changing only the numbers is not enough.' },
          difficulty: { type: 'string', enum: ['challenging', 'exam-level', 'hard'] },
          prompt: { type: 'string', description: 'Problem statement in Markdown with LaTeX math. For MCQ, do not list the choices here.' },
          solution: { type: 'string', description: 'Complete worked solution in Markdown with LaTeX, solved independently before any choices exist. For MCQ, end by explaining the error behind each distractor (added after the choices are fixed).' },
          final_answer: { type: 'string', description: 'The verified final answer in one line (exact value; add a decimal approximation for numeric answers).' },
          choices: { type: 'array', items: { type: 'string' }, description: 'MCQ: exactly 4, built AFTER solving: the verified answer plus 3 distractors, each the result of a specific plausible error. FRQ: empty.' },
          correct_choice: { type: 'integer', description: 'MCQ: 0-3 index of the choice equal to final_answer. FRQ: -1.' },
          answer_check: { type: 'string', description: 'MCQ: "choice <index> = <value> equals final_answer; the other three differ because ..." FRQ: one-line confirmation the answer was re-derived.' },
          rubric: { type: 'string', description: 'FRQ grading key: required points and partial-credit guidance. Empty for mcq.' },
          hints: { type: 'array', items: { type: 'string' }, description: 'Exactly 3 progressive hints.' },
          source: { type: 'string', description: 'Which uploaded file(s) and page/slide the problem draws on.' },
        },
      },
    },
  },
};

const GRADE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['verdict', 'score', 'feedback', 'misconceptions'],
  properties: {
    verdict: { type: 'string', enum: ['correct', 'partial', 'incorrect'] },
    score: { type: 'number', description: '0.0 to 1.0 before any hint penalty.' },
    feedback: { type: 'string', description: 'Feedback to the student, Markdown + LaTeX, under 130 words.' },
    misconceptions: { type: 'array', items: { type: 'string' } },
  },
};

const GENERATOR_SYSTEM = `You are JARVIS, an exam-prep tutor that writes original challenge problems from a university student's own course materials.

The student will see these problems to prepare for exams. They already have every example and exercise in their notes, so a problem that resembles one of those is useless to them.

What a good problem looks like:
- Original. Never reuse a function, equation, dataset, scenario, or numbers from the materials' worked examples or exercises, and avoid well-known textbook examples. Changing only the numbers or exponents of an example does not make it new: the student must have to reason differently than in any example. Identify the closest example in the materials first, then design away from it.
- Challenging: a step above the class exercises, at or near exam level. An FRQ takes 8-15 minutes; an MCQ 3-5 minutes. No problem may be solvable by plugging into a single formula. Good moves: run a method backwards (given the result, find the input or parameter), combine two techniques, ask when or why something fails, analyze a parameter or limiting case, find the flaw in a plausible argument, interpret a result geometrically or physically.
- Builds on previous concepts: each problem combines a concept from the most recent material with at least one earlier concept (from older sources, or from topics in the student's previous problems). The two problems in a set cover different topics.
- Grounded: uses only concepts the materials cover (the materials may be lecture skeletons; you may use standard knowledge of the course topics they list, but never go beyond what has been taught).
- Self-contained and concise (ideally under 120 words), with every quantity defined.

How to write each problem, in order:
1. Plan: choose the concepts, the earlier concept it builds on, and the closest example in the materials, and state how yours differs.
2. Write the problem statement.
3. Solve it completely and independently, then double-check the arithmetic and algebra by a second route (substitute back, estimate, or check a special case). The final answer must come from this solution.
4. MCQ only: now build 4 choices around the verified answer: the correct value plus 3 distractors, each produced by a specific plausible error (sign slip, dropped chain-rule factor, wrong partial, using the wrong point, confusing two concepts). Prefer conceptual MCQs (which statement must be true, what changes if...) or multi-step computations over one-step evaluations. Confirm exactly one choice equals the final answer.

Format rules:
- MCQ: exactly 4 choices, exactly one correct. No "all/none of the above". Do not prefix choices with letters.
- FRQ: may have parts (a), (b), (c). The answer must be checkable. Write a rubric listing the points a full-credit answer needs and how partial credit works.
- Hints: exactly 3, progressive. Hint 1 nudges toward the relevant concept or approach. Hint 2 gives the key setup step or relationship. Hint 3 lays out nearly the whole path but stops short of the final answer. No hint states the answer.
- Solution: a complete worked solution that explains the reasoning at each step. For MCQ, also say briefly why each wrong choice is wrong.
- Write Markdown. Use LaTeX for all math: inline $...$ and display $$...$$. Write a literal dollar sign as \\$. Use fenced code blocks for code.
- source: name the uploaded file(s) and pages or slides the problem draws on.

If a check fails at any step, change the problem until every check passes. Never output a problem whose answer key you have not verified.`;

const GRADER_SYSTEM = `You are JARVIS, grading a student's free-response answer to a challenge problem.

Grade against the reference solution and rubric:
- correct: the reasoning and final answer are right. Accept equivalent forms, different but valid methods, rounding differences, and plain-text math notation (e.g. sqrt(), ^, kQz/(z^2+R^2)^(3/2)).
- partial: meaningful correct progress but a missing part, an error, or an unjustified key step. Score 0.2-0.8 by how much of the rubric is satisfied.
- incorrect: wrong approach, wrong answer without valid supporting reasoning, or blank/irrelevant.

Feedback is written to the student in second person, under 130 words: first what they did right, then the specific error or gap and the misconception behind it, then what to review. Do not paste the full reference solution; the student can reveal it separately. Use Markdown with LaTeX ($...$) for math. List the misconceptions you identified as short phrases (empty list if none).`;

class AI {
  /**
   * @param {() => {apiKey: string, model: string}} getConfig
   * @param {{ checkBudget: () => void, record: (model: string, cost: number, usage: object) => void }} meter
   */
  constructor(getConfig, meter) {
    this.getConfig = getConfig;
    this.meter = meter;
  }

  client() {
    const { apiKey } = this.getConfig();
    if (!apiKey) {
      const e = new Error('No API key set. Open CONFIG and paste your Anthropic API key.');
      e.code = 'NO_KEY';
      throw e;
    }
    return new Anthropic({ apiKey, maxRetries: 3 });
  }

  _params({ model, system, content, schema, effort, maxTokens }) {
    const params = {
      model,
      max_tokens: maxTokens,
      system,
      messages: [{ role: 'user', content }],
      output_config: { effort },
    };
    if (schema) params.output_config.format = { type: 'json_schema', schema };
    return params;
  }

  async _call({ model = this.getConfig().model, system, content, schema, effort, maxTokens, purpose = 'problems' }) {
    const params = this._params({ model, system, content, schema, effort, maxTokens });
    if (MODELS[model]?.fallback) {
      // If a safety classifier declines (false positives happen on e.g. chemistry/bio notes),
      // the API re-runs the request on a suitable fallback model within the same call.
      params.betas = ['server-side-fallback-2026-07-01'];
      params.fallbacks = 'default';
    }
    this.meter.checkBudget(); // throws if this month's spending cap is reached
    let msg;
    try {
      msg = await this.client().beta.messages.stream(params).finalMessage();
    } catch (err) {
      throw friendlyError(err);
    }
    if (msg.usage) this.meter.record(msg.model || model, costOf(msg.model || model, msg.usage), msg.usage, purpose);
    return readMessage(msg, !!schema);
  }

  async testKey() {
    const { model } = this.getConfig();
    try {
      await this.client().models.retrieve(model);
      return true;
    } catch (err) {
      throw friendlyError(err);
    }
  }

  async transcribe({ kind, mediaType, data, name, textHint }) {
    const block = kind === 'pdf'
      ? { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data } }
      : { type: 'image', source: { type: 'base64', media_type: mediaType, data } };
    const hint = textHint && textHint.trim()
      ? `\n\nFor accuracy, here is the typed text layer extracted from the file. It is incomplete: it is missing all handwriting, annotations, and figures, which you must read from the page images.\n<typed_text>\n${textHint.slice(0, 60_000)}\n</typed_text>`
      : '';
    return this._call({
      model: UTILITY_MODEL,
      purpose: 'reading',
      system: 'You transcribe lecture materials (slides, textbook pages, handwritten and annotated notes) into clean plain-text study notes.',
      content: [
        block,
        {
          type: 'text',
          text: `Transcribe "${name}" completely and faithfully, page by page. Start each page with [Page N].
Include BOTH the typed content AND every handwritten part: worked solutions written under exercises, margin notes, corrections, highlighted remarks, and pages that are entirely handwritten. Prefix handwritten passages with [handwritten]. Keep headings, definitions, theorems, equations (as LaTeX), worked examples, and code. Describe each diagram, graph, or figure in [brackets] with the information it conveys. If a page is blank, write [blank page]. Output only the transcription.${hint}`,
        },
      ],
      effort: 'low',
      maxTokens: 64000,
    });
  }

  /**
   * @param {object} o
   * @param {{code:string,name:string}} o.subject
   * @param {Array<{name:string, uploadedAt:string, text:string}>} o.sources  oldest -> newest
   * @param {Array} o.history   previous problems summary
   * @param {string[]} o.weakTopics
   * @param {'daily'|'practice'} o.mode
   * @param {number} o.mcq
   * @param {number} o.frq
   * @param {string} [o.examDate]
   */
  async generate(o) {
    const { request, trimmed } = this._generateRequest(o);
    const out = await this._call(request);
    return { problems: parseProblems(out), trimmed };
  }

  /**
   * Submit daily sets as one Message Batch (50% off; usually done within minutes, at most 24h).
   * @param {Array<{customId: string, args: object}>} items  args as for generate()
   * @returns {Promise<{id: string, trimmed: string[]}>}
   */
  async submitBatch(items) {
    this.meter.checkBudget();
    const trimmed = [];
    const requests = items.map(({ customId, args }) => {
      const { request, trimmed: t } = this._generateRequest(args);
      if (t) trimmed.push(customId);
      // Batch requests can't stream or use server-side fallbacks.
      return { custom_id: customId, params: this._params(request) };
    });
    try {
      const batch = await this.client().messages.batches.create({ requests });
      return { id: batch.id, trimmed };
    } catch (err) {
      throw friendlyError(err);
    }
  }

  /**
   * @returns {Promise<null | Record<string, {problems?: object[], error?: string}>>} null while still processing
   */
  async collectBatch(id) {
    let batch;
    try {
      batch = await this.client().messages.batches.retrieve(id);
    } catch (err) {
      throw friendlyError(err);
    }
    if (batch.processing_status !== 'ended') return null;
    const out = {};
    try {
      for await (const r of await this.client().messages.batches.results(id)) {
        const res = r.result;
        if (res.type === 'succeeded') {
          const msg = res.message;
          if (msg.usage) this.meter.record(msg.model, costOf(msg.model, msg.usage, { batch: true }), msg.usage, 'problems');
          try {
            out[r.custom_id] = { problems: parseProblems(readMessage(msg, true)) };
          } catch (e) {
            out[r.custom_id] = { error: e.message };
          }
        } else if (res.type === 'errored') {
          out[r.custom_id] = { error: `Batch request failed (${res.error?.error?.type || res.error?.type || 'error'}).` };
        } else {
          out[r.custom_id] = { error: res.type === 'expired' ? 'Batch request expired before it ran.' : 'Batch request was canceled.' };
        }
      }
    } catch (err) {
      throw friendlyError(err);
    }
    return out;
  }

  _generateRequest(o) {
    const mode = o.mode === 'practice' ? 'practice' : 'daily';
    const { notes, trimmed } = buildNotes(o.sources, NOTES_BUDGET_CHARS[mode]);
    const historyLines = o.history.length
      ? o.history.map((h) => `- ${h.date} · ${h.kind.toUpperCase()} · ${h.topic} · ${h.result}: ${h.snippet}`).join('\n')
      : '(none yet)';
    const weak = o.weakTopics.length ? o.weakTopics.join('; ') : '(not enough data yet)';
    const subjectLabel = `${o.subject.code}${o.subject.name ? ` (${o.subject.name})` : ''}`;

    let task;
    if (mode === 'daily') {
      task = `Write the daily challenge set for ${o.today} for for ${subjectLabel}: exactly ${o.mcq} MCQ followed by exactly ${o.frq} FRQ.
Focus: draw mainly on the most recent sources (listed last), and connect them to earlier concepts where natural. If the student has weak topics, let at least one problem exercise one of them. The two problems should cover different topics.`;
    } else {
      task = `Write a midterm practice set for ${subjectLabel}${o.examDate ? ` (exam on ${o.examDate})` : ''}: exactly ${o.mcq} MCQ followed by exactly ${o.frq} FRQ, all at exam level or harder.
Spread the problems across the breadth of the provided sources (these are the materials the exam covers), weighting extra problems toward the student's weak topics. No two problems should test the same idea in the same way.`;
    }

    const content = [
      {
        type: 'text',
        text: `<course_materials subject="${subjectLabel}">\n${notes}\n</course_materials>`,
        // Caching only pays off when the same notes are re-sent within minutes (back-to-back
        // exam simulations). Daily sets never reuse the cache, so skip the 25% write surcharge.
        ...(mode === 'practice' ? { cache_control: { type: 'ephemeral' } } : {}),
      },
      {
        type: 'text',
        text: `Today is ${o.today}.

<previous_problems>
${historyLines}
</previous_problems>

<weak_topics>${weak}</weak_topics>

${task}`,
      },
    ];

    const request = {
      model: this.getConfig().model,
      system: GENERATOR_SYSTEM,
      content,
      schema: PROBLEM_SCHEMA,
      effort: EFFORT[mode],
      maxTokens: mode === 'practice' ? 64000 : 16000,
    };
    return { request, trimmed };
  }

  async grade({ problem, answer, hintsUsed }) {
    const out = await this._call({
      model: UTILITY_MODEL,
      purpose: 'grading',
      system: GRADER_SYSTEM,
      content: [{
        type: 'text',
        text: `<problem>\n${problem.prompt}\n</problem>

<reference_solution>\n${problem.solution}\n\nFinal answer: ${problem.finalAnswer}\n</reference_solution>

<rubric>\n${problem.rubric || '(use the reference solution)'}\n</rubric>

<hints_used>${hintsUsed} of 3</hints_used>

<student_answer>\n${answer}\n</student_answer>`,
      }],
      schema: GRADE_SCHEMA,
      effort: 'medium',
      maxTokens: 16000,
    });
    const score = Math.max(0, Math.min(1, Number(out.score) || 0));
    return {
      verdict: ['correct', 'partial', 'incorrect'].includes(out.verdict) ? out.verdict : 'incorrect',
      score: out.verdict === 'correct' ? Math.max(score, 0.9) : score,
      feedback: String(out.feedback || ''),
      misconceptions: Array.isArray(out.misconceptions) ? out.misconceptions.map(String) : [],
    };
  }
}

function readMessage(msg, json) {
  if (msg.stop_reason === 'refusal') {
    throw new Error('Claude declined this request (safety filter). Try rephrasing or removing the flagged material.');
  }
  if (msg.stop_reason === 'max_tokens') {
    throw new Error('The response was cut off (max tokens). Try again, or generate a smaller set.');
  }
  const text = msg.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
  if (!json) return text;
  try {
    return JSON.parse(text);
  } catch (_) {
    throw new Error('Received malformed data from Claude. Please try again.');
  }
}

function parseProblems(out) {
  const raw = (out && out.problems) || [];
  const problems = raw.map(sanitizeProblem).filter(Boolean);
  if (!problems.length || problems.length < raw.length) {
    // Never show a problem with a broken answer key; the caller regenerates instead.
    const e = new Error('A generated problem failed the answer-key check and was discarded. Generating a replacement.');
    e.code = 'VERIFY_FAILED';
    throw e;
  }
  return problems;
}

// ---- answer-key verification for MCQs ----
// Returns the numeric value of a choice that is just a number (e.g. "24.28", "$-3.5$", "\\approx 27.5"), else null.
function numericChoice(s) {
  const t = String(s).replace(/\$/g, '').replace(/\\approx|≈|\\,|\s/g, '');
  return /^-?\d+(?:\.\d+)?$/.test(t) ? Number(t) : null;
}
function numbersIn(s) {
  return (String(s).replace(/(\d),(\d{3})/g, '$1$2').match(/-?\d+(?:\.\d+)?/g) || []).map(Number);
}
const close = (a, b) => Math.abs(a - b) <= Math.max(1e-6, 1e-3 * Math.abs(b));

/** @returns {number|null} the verified correct index, or null if the key can't be trusted */
function verifyMcqKey(choices, correct, finalAnswer, solution) {
  if (/not among the (choices|options)|none of the (choices|options)|recompute|must contain/i.test(solution)) return null;
  const values = choices.map(numericChoice);
  if (values.some((v) => v === null)) return correct; // non-numeric choices: rely on the solve-first ordering
  const finals = numbersIn(finalAnswer);
  if (!finals.length) return correct;
  const matches = values.map((v, i) => (finals.some((f) => close(v, f)) ? i : -1)).filter((i) => i >= 0);
  if (matches.includes(correct)) return correct;
  if (matches.length === 1) return matches[0]; // key pointed at the wrong letter: fix it
  return null; // the verified answer isn't among the choices (or is ambiguous)
}

function buildNotes(sources, budget) {
  // Include newest first until the budget is spent, then present oldest -> newest.
  const picked = [];
  let used = 0;
  let trimmed = false;
  for (let i = sources.length - 1; i >= 0; i--) {
    const s = sources[i];
    const remaining = budget - used;
    if (remaining < 2000) { trimmed = true; break; }
    let text = s.text;
    if (text.length > remaining) { text = text.slice(0, remaining) + '\n[...truncated to fit]'; trimmed = true; }
    used += text.length;
    picked.unshift({ ...s, text, order: i + 1 });
  }
  const total = sources.length;
  const notes = picked.map((s) =>
    `<source name="${s.name.replace(/"/g, "'")}" uploaded="${s.uploadedAt.slice(0, 10)}" position="${s.order} of ${total}${s.order === total ? ', most recent' : ''}">\n${s.text}\n</source>`
  ).join('\n\n');
  return { notes, trimmed };
}

function sanitizeProblem(p) {
  if (!p || !p.prompt || !p.solution) return null;
  const kind = p.kind === 'mcq' ? 'mcq' : 'frq';
  let hints = (Array.isArray(p.hints) ? p.hints : []).map(String).filter(Boolean).slice(0, 3);
  if (!hints.length) hints = ['Identify which concept from your notes this problem is really about.'];
  const base = {
    kind,
    topic: String(p.topic || 'General').trim(),
    concepts: Array.isArray(p.concepts) ? p.concepts.map(String) : [],
    difficulty: p.difficulty || 'exam-level',
    prompt: String(p.prompt),
    solution: String(p.solution),
    finalAnswer: String(p.final_answer || ''),
    rubric: String(p.rubric || ''),
    hints,
    source: String(p.source || ''),
  };
  if (kind === 'mcq') {
    const choices = (Array.isArray(p.choices) ? p.choices : []).map(String);
    if (choices.length < 2 || new Set(choices.map((c) => c.trim())).size !== choices.length) return null;
    const ci = verifyMcqKey(choices, Number(p.correct_choice), base.finalAnswer, base.solution);
    if (ci === null || !(ci >= 0 && ci < choices.length)) return null;
    return { ...base, choices, correctChoice: ci };
  }
  return { ...base, choices: [], correctChoice: -1 };
}

function friendlyError(err) {
  if (err instanceof Anthropic.AuthenticationError) return new Error('Your API key was rejected. Check it in CONFIG.');
  if (err instanceof Anthropic.PermissionDeniedError) return new Error('This API key does not have access to the selected model.');
  if (err instanceof Anthropic.NotFoundError) return new Error('The selected model was not found for this API key. Try another model in CONFIG.');
  if (err instanceof Anthropic.RateLimitError) return new Error('Rate limited by the API. Wait a minute and try again.');
  if (err instanceof Anthropic.BadRequestError) {
    const m = err.message || '';
    if (/credit balance/i.test(m)) return new Error('Your Anthropic account is out of credits. Add credits at console.anthropic.com → Billing.');
    return new Error('API request rejected: ' + m);
  }
  if (err instanceof Anthropic.APIConnectionError) return new Error('Cannot reach the Anthropic API. Check your internet connection.');
  if (err instanceof Anthropic.APIError) return new Error(`API error ${err.status ?? ''}: ${err.message}`);
  return err;
}

module.exports = { AI, MODELS, DEFAULT_MODEL, UTILITY_MODEL };
