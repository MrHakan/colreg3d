/** Persistence is optional. Validate every value crossing the storage boundary. */
import { IMAZU_CASE_NUMBERS } from './imazu.js';
export const PREFERENCES_KEY = 'colreg3d:prefs';
export const PROGRESS_KEY = 'colreg3d:quiz';

export function readStored(key, storage) {
  try {
    const value = JSON.parse((storage ?? globalThis.localStorage).getItem(key));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  } catch { return {}; }
}

export function writeStored(key, value, storage) {
  try {
    (storage ?? globalThis.localStorage).setItem(key, JSON.stringify(value));
    return true;
  } catch { return false; }
}

const choice = (value, allowed, fallback) => allowed.includes(value) ? value : fallback;

/** Simulation-mode setup; option lists mirror voyage.js. */
export const VOYAGE_CHOICES = Object.freeze({
  scenario: ['strait', 'harbour', 'open', 'imazu'],
  ship: ['container', 'ferry', 'coaster', 'tug'],
  density: ['moderate', 'light', 'heavy'],
  visibility: ['clear', 'haze', 'fog'],
  sea: ['moderate', 'calm', 'rough'],
  drill: IMAZU_CASE_NUMBERS
});

function loadVoyage(value) {
  const v = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  return Object.fromEntries(Object.entries(VOYAGE_CHOICES).map(([key, list]) => [key, choice(v[key], list, list[0])]));
}

const count = (value) => Number.isSafeInteger(value) && value >= 0 ? value : 0;

export function loadPreferences(storage) {
  const value = readStored(PREFERENCES_KEY, storage);
  return {
    mode: choice(value.mode, ['learn', 'quiz', 'simulator', 'voyage'], 'learn'),
    daylight: choice(value.daylight, ['day', 'night'], 'night'),
    perf: choice(value.perf, ['full', 'lite'], 'full'),
    quizMode: choice(value.quizMode, ['A', 'B', 'C'], 'A'),
    shapes: value.shapes === true, arcs: value.arcs === true, debug: value.debug === true,
    selectedEntry: typeof value.selectedEntry === 'string' ? value.selectedEntry : null,
    voyage: loadVoyage(value.voyage)
  };
}

export function emptyProgress() {
  return { best: 0, answered: 0, correct: 0, bestStreak: 0, perRule: {} };
}

export function loadProgress(storage) {
  const value = readStored(PROGRESS_KEY, storage);
  const progress = emptyProgress();
  for (const key of ['best', 'answered', 'correct', 'bestStreak']) progress[key] = count(value[key]);
  progress.correct = Math.min(progress.correct, progress.answered);
  progress.bestStreak = Math.min(progress.bestStreak, progress.correct);
  if (value.perRule && typeof value.perRule === 'object') {
    for (const [rule, record] of Object.entries(value.perRule)) {
      if (!/^(2[3-9]|30|31)$/.test(rule) || !record || typeof record !== 'object') continue;
      const seen = count(record.seen);
      progress.perRule[rule] = { seen, missed: Math.min(count(record.missed), seen) };
    }
  }
  return progress;
}
