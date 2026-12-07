/* ==========================================================================
   COLREG 3D — Quiz engine
   --------------------------------------------------------------------------
   Three question modes, all generated from data/colreg-rules.json rather than
   from a fixed question bank, so adding a configuration to the data adds
   questions everywhere automatically.

     Mode A  Identify the aspect & vessel type
             Random bearing and range; name what she is from her lights.
     Mode B  Night to day matching
             Given the night display, pick the matching daytime shapes.
     Mode C  Rule reference search
             Given a scenario, name the applicable Rule.

   Distractors are drawn from each entry's quizHints.commonConfusions first —
   the configurations learners genuinely mix up — and only then padded at
   random. A quiz whose wrong answers are obviously wrong teaches nothing.

   Progress persists in localStorage, including per-rule miss counts so the
   Progress panel can flag weak areas.
   ========================================================================== */

import { emptyProgress, loadProgress, writeStored, PROGRESS_KEY } from './storage.js';
import { inSector } from './navigation.js';
import { createQuestion, describeShapes, phraseLight, describeLights, isParentRule } from './quiz-core.js';

const MODE_LABELS = {
  A: 'Identify the aspect',
  B: 'Night → day matching',
  C: 'Rule reference'
};

/* Scoring: a correct answer is worth 100 × multiplier, where the multiplier
   climbs with the streak and is capped so a long run cannot dwarf everything
   that follows. */
const BASE_POINTS = 100;
const MAX_MULTIPLIER = 3;
const multiplierFor = (streak) => Math.min(MAX_MULTIPLIER, 1 + streak * 0.2);

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => Array.from(document.querySelectorAll(sel));

/* ── Entry point ───────────────────────────────────────────────────────── */

/**
 * @param {{bus: EventTarget, data: object, scene: object, lights: object}} ctx
 */
export async function initQuiz(ctx) {
  const { bus, data, scene, lights } = ctx;

  const el = {
    question: $('#quiz-question'),
    answers: $('#quiz-answers'),
    feedback: $('#quiz-feedback'),
    index: $('#quiz-index'),
    modeLabel: $('#quiz-mode-label'),
    submit: $('#btn-quiz-submit'),
    next: $('#btn-quiz-next'),
    reset: $('#btn-reset-progress'),
    score: $('#quiz-score'),
    streak: $('#quiz-streak'),
    mult: $('#quiz-mult'),
    best: $('#quiz-best'),
    weak: $('#quiz-weak')
  };

  if (!el.answers || !data?.entries?.length) return { pending: true };

  const entries = data.entries;

  let progress = loadProgress();
  const hasScene = scene && !scene.pending && !scene.failed;
  let mode = ['A', 'B', 'C'].includes(ctx.initialMode) ? ctx.initialMode : 'A';
  if (!hasScene && mode === 'A') mode = 'B';
  let score = 0;
  let streak = 0;
  let questionNo = 0;
  let current = null;      // the live question
  let selected = null;     // index of the chosen answer
  let answered = false;

  /* ── Explanations ──────────────────────────────────────────────────── */

  function sectorName(deg) {
    const b = ((deg % 360) + 360) % 360;
    if (b === 0) return 'right ahead';
    if (b === 180) return 'right astern';
    if (b < 90) return 'on her starboard bow';
    if (b < 180) return 'on her starboard quarter';
    if (b < 270) return 'on her port quarter';
    return 'on her port bow';
  }

  function explainIdentity(correct, chosen, bearing) {
    const lines = [
      `She is a <strong>${correct.name}</strong> — ${correct.rule.citation}.`,
      correct.summary ?? '',
      `You are ${sectorName(bearing)}, at a relative bearing of ` +
      `${String(Math.round(bearing)).padStart(3, '0')}°, which is why ` +
      `${visibleFromHere(correct, bearing)}.`
    ];
    if (chosen && chosen.id !== correct.id) {
      lines.push(`You chose <em>${chosen.text}</em>, which is ${chosen.entry.rule.citation}. ` +
                 `${correct.quizHints?.keySignature ?? ''}`);
    }
    return lines.filter(Boolean).join(' ');
  }

  function explainShapes(correct, chosen) {
    const lines = [
      `<strong>${describeShapes(correct)}</strong> — ${correct.rule.citation}.`,
      `Her night display (${describeLights(correct)}) identifies her as a ` +
      `${correct.name.toLowerCase()}.`
    ];
    if (chosen && chosen.id !== correct.id) {
      lines.push(`Those shapes belong to a ${chosen.entry.name.toLowerCase()} ` +
                 `(${chosen.entry.rule.citation}).`);
    }
    return lines.join(' ');
  }

  function explainRule(correct, chosen) {
    const lines = [
      `<strong>${correct.rule.citation}</strong> — ${correct.name}.`,
      correct.summary ?? ''
    ];
    if (chosen && chosen.id !== correct.id) {
      if (isParentRule(chosen.text, correct.rule.citation)) {
        lines.push(`${correct.rule.citation} is part of ${chosen.text}.`);
      } else {
        lines.push(`${chosen.text} covers a ${chosen.entry.name.toLowerCase()} instead.`);
      }
    }
    if (correct.quizHints?.keySignature) {
      lines.push(`Remember: ${correct.quizHints.keySignature}`);
    }
    return lines.join(' ');
  }

  /** Names the lights actually inside their arcs from this bearing. */
  function visibleFromHere(entry, bearing) {
    const visible = (entry.lights || []).filter((l) => {
      return inSector(l, bearing);
    });

    if (!visible.length) return 'none of her lights bear on you';
    return `you can see her ${visible.map(phraseLight).join(' and ')}`;
  }

  /* ── Rendering ─────────────────────────────────────────────────────── */

  function renderScoreboard() {
    if (el.score) el.score.textContent = score.toLocaleString('en');
    if (el.streak) el.streak.textContent = streak;
    if (el.mult) el.mult.textContent = `×${multiplierFor(streak).toFixed(1)}`;
    if (el.best) el.best.textContent = progress.best.toLocaleString('en');
    renderWeakAreas();
  }

  function renderWeakAreas() {
    if (!el.weak) return;

    /* A rule counts as weak once it has been seen enough times for the ratio
       to mean anything and is still being missed more than a third of the
       time. Below that threshold one unlucky guess would flag it. */
    const weak = Object.entries(progress.perRule)
      .filter(([, v]) => v.seen >= 3 && v.missed / v.seen > 0.34)
      .sort((a, b) => (b[1].missed / b[1].seen) - (a[1].missed / a[1].seen));

    el.weak.replaceChildren();

    if (!weak.length) {
      const li = document.createElement('li');
      li.className = 'weak__empty';
      li.textContent = progress.answered
        ? 'No weak areas flagged — keep going.'
        : 'No data yet — answer some questions.';
      el.weak.append(li);
      return;
    }

    for (const [rule, v] of weak) {
      const li = document.createElement('li');
      li.className = 'weak__row';
      li.innerHTML =
        `<strong>Rule ${rule}</strong>` +
        `<span>missed ${v.missed} of ${v.seen}</span>` +
        `<span>${Math.round((v.missed / v.seen) * 100)}%</span>`;
      el.weak.append(li);
    }
  }

  function renderQuestion() {
    if (!current) return;

    if (el.index) el.index.textContent = String(questionNo);
    if (el.modeLabel) el.modeLabel.textContent = MODE_LABELS[current.mode];
    if (el.question) el.question.textContent = current.prompt;

    el.answers.replaceChildren();

    current.options.forEach((opt, i) => {
      const li = document.createElement('li');

      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'answer';
      btn.setAttribute('role', 'radio');
      btn.setAttribute('aria-checked', 'false');
      btn.dataset.index = String(i);
      // Roving tabindex: the group is one tab stop, arrows move within it.
      btn.tabIndex = i === 0 ? 0 : -1;

      const key = document.createElement('span');
      key.className = 'answer__key';
      key.setAttribute('aria-hidden', 'true');
      key.textContent = String(i + 1);

      const text = document.createElement('span');
      text.textContent = opt.text;

      btn.append(key, text);
      btn.addEventListener('click', () => selectAnswer(i));
      li.append(btn);
      el.answers.append(li);
    });

    if (el.feedback) { el.feedback.hidden = true; el.feedback.replaceChildren(); }
    if (el.submit) el.submit.disabled = true;
    if (el.next) el.next.disabled = true;

    selected = null;
    answered = false;
  }

  function selectAnswer(i) {
    if (answered) return;
    selected = i;

    $$('#quiz-answers .answer').forEach((btn, j) => {
      btn.setAttribute('aria-checked', String(j === i));
      btn.tabIndex = j === i ? 0 : -1;
    });

    if (el.submit) el.submit.disabled = false;
  }

  function submit() {
    if (answered || selected === null || !current) return;
    answered = true;

    const chosen = current.options[selected];
    const parentMatch = current.mode === 'C' && isParentRule(chosen.text, current.entry.rule.citation);
    const isCorrect = chosen.id === current.correctId || parentMatch;
    const ruleNo = String(current.entry.rule.number);

    // Score and streak
    if (isCorrect) {
      score += Math.round(BASE_POINTS * multiplierFor(streak));
      streak += 1;
    } else {
      streak = 0;
    }

    // Persist
    progress.answered += 1;
    if (isCorrect) progress.correct += 1;
    progress.best = Math.max(progress.best, score);
    progress.bestStreak = Math.max(progress.bestStreak, streak);

    const rec = progress.perRule[ruleNo] ??= { seen: 0, missed: 0 };
    rec.seen += 1;
    if (!isCorrect) rec.missed += 1;
    writeStored(PROGRESS_KEY, progress);

    // Mark the options
    $$('#quiz-answers .answer').forEach((btn, j) => {
      const opt = current.options[j];
      btn.disabled = true;
      if (opt.id === current.correctId || (j === selected && parentMatch)) btn.dataset.result = 'correct';
      else if (j === selected) btn.dataset.result = 'wrong';
    });

    // Feedback
    if (el.feedback) {
      el.feedback.hidden = false;
      el.feedback.dataset.result = isCorrect ? 'correct' : 'wrong';
      el.feedback.replaceChildren();

      const verdict = document.createElement('p');
      verdict.className = 'feedback__verdict';
      verdict.textContent = isCorrect
        ? `Correct  ·  +${Math.round(BASE_POINTS * multiplierFor(streak - 1))} points`
        : 'Not quite';
      el.feedback.append(verdict);

      const body = document.createElement('p');
      body.innerHTML = current.explain(chosen);
      el.feedback.append(body);

      const cite = document.createElement('span');
      cite.className = 'feedback__cite';
      cite.textContent = current.entry.rule.citation;
      el.feedback.append(cite);
    }

    // Point at the lights the explanation is about.
    lights?.setHighlight?.(current.highlight());

    if (el.submit) el.submit.disabled = true;
    if (el.next) { el.next.disabled = false; el.next.focus(); }

    renderScoreboard();
    bus?.dispatchEvent(new CustomEvent('quiz:answered', {
      detail: { correct: isCorrect, rule: ruleNo, entry: current.entry }
    }));
  }

  function nextQuestion() {
    questionNo += 1;
    current = createQuestion(mode, entries);
    current.explain = (chosen) => mode === 'A'
      ? explainIdentity(current.entry, chosen, current.bearing)
      : mode === 'B' ? explainShapes(current.entry, chosen) : explainRule(current.entry, chosen);

    lights?.setHighlight?.([]);
    lights?.setConfiguration?.(current.entry);
    scene?.lookFromBearing?.(current.bearing, current.range, 72);

    renderQuestion();

    // Move focus to the first answer so keyboard users land in the right place.
    el.answers.querySelector('.answer')?.focus();
  }

  function setMode(next) {
    if (!['A', 'B', 'C'].includes(next) || (!hasScene && next === 'A')) return;
    mode = next;
    $$('[data-quiz-mode]').forEach((btn) => {
      btn.setAttribute('aria-checked', String(btn.dataset.quizMode === next));
    });
    bus?.dispatchEvent(new CustomEvent('quiz:mode', { detail: { mode } }));
    nextQuestion();
  }

  function resetProgress() {
    progress = emptyProgress();
    writeStored(PROGRESS_KEY, progress);
    score = 0;
    streak = 0;
    renderScoreboard();
  }

  /* ── Wiring ────────────────────────────────────────────────────────── */

  el.submit?.addEventListener('click', submit);
  el.next?.addEventListener('click', nextQuestion);
  el.reset?.addEventListener('click', resetProgress);

  $$('[data-quiz-mode]').forEach((btn) => {
    btn.addEventListener('click', () => setMode(btn.dataset.quizMode));
  });

  /* Arrow keys move between answers; Enter selects, then submits. */
  el.answers.addEventListener('keydown', (ev) => {
    const buttons = $$('#quiz-answers .answer');
    const idx = buttons.indexOf(document.activeElement);
    if (idx < 0) return;

    let next = null;
    switch (ev.key) {
      case 'ArrowDown': case 'ArrowRight': next = (idx + 1) % buttons.length; break;
      case 'ArrowUp': case 'ArrowLeft': next = (idx - 1 + buttons.length) % buttons.length; break;
      case 'Home': next = 0; break;
      case 'End': next = buttons.length - 1; break;
      case ' ': case 'Enter':
        ev.preventDefault();
        if (selected === idx && !answered) submit(); else selectAnswer(idx);
        return;
      default: return;
    }

    ev.preventDefault();
    buttons[next].focus();
    if (!answered) selectAnswer(next);
  });

  /* 1–4 pick answers and N advances, only while the quiz is the visible mode. */
  document.addEventListener('keydown', (ev) => {
    if (ev.defaultPrevented || document.documentElement.dataset.mode !== 'quiz') return;
    if (ev.ctrlKey || ev.metaKey || ev.altKey || document.querySelector('#help-dialog')?.open) return;
    const tag = ev.target?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || ev.target?.isContentEditable) return;

    if (ev.key >= '1' && ev.key <= '4') {
      const idx = Number(ev.key) - 1;
      const buttons = $$('#quiz-answers .answer');
      if (idx < buttons.length) {
        ev.preventDefault();
        if (!answered) {
          selectAnswer(idx);
          buttons[idx].focus();
        }
      }
      return;
    }

    if ((ev.key === 'n' || ev.key === 'N') && !el.next?.disabled) {
      ev.preventDefault();
      nextQuestion();
    }
  });

  /* Entering quiz mode poses a question; leaving it clears the highlight so
     the Learn view is not left with a pulsing light. */
  bus?.addEventListener('mode:change', (e) => {
    if (e.detail.mode === 'quiz') {
      if (!current) nextQuestion();
      else {
        lights?.setConfiguration?.(current.entry);
        scene?.lookFromBearing?.(current.bearing, current.range, 72);
        if (answered) lights?.setHighlight?.(current.highlight());
      }
    } else {
      lights?.setHighlight?.([]);
    }
  });

  $$('[data-quiz-mode]').forEach((button) => {
    button.setAttribute('aria-checked', String(button.dataset.quizMode === mode));
    if (!hasScene && button.dataset.quizMode === 'A') {
      button.disabled = true;
      button.title = 'Aspect identification requires a working 3D view';
    }
  });
  renderScoreboard();
  if (document.documentElement.dataset.mode === 'quiz') nextQuestion();

  return {
    pending: false,
    get mode() { return mode; },
    get score() { return score; },
    get streak() { return streak; },
    get current() { return current; },
    setMode, next: nextQuestion, submit, selectAnswer, resetProgress,
    get progress() { return progress; }
  };
}
