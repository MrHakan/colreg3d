/** Encounter controller. It remains usable when the optional 3D view fails. */
import { classifyEncounter, PRESETS } from './encounter.js';
import { createEncounterView } from './encounter-view.js';
export { classifyEncounter, PRESETS } from './encounter.js';

const degrees = (value) => `${String(Math.round(value) % 360).padStart(3, '0')}°`;
export function formatTime(seconds) {
  if (!Number.isFinite(seconds)) return '—';
  const rounded = Math.max(0, Math.round(seconds));
  const minutes = Math.floor(rounded / 60);
  return minutes ? `${minutes}m ${String(rounded % 60).padStart(2, '0')}s` : `${rounded}s`;
}

/** Responsibility labels for the Encounters panel; head-on has no stand-on vessel. */
export function roleLabels(verdict) {
  if (/^Rule 14/.test(verdict.rule)) {
    const label = `Both alter to starboard (${verdict.rule})`;
    return { own: label, target: label };
  }
  const roles = { standon: 'Stand-on — keep course and speed', giveway: 'Give-way — keep out of the way', none: 'Continue monitoring' };
  return { own: roles[verdict.ownRole] ?? '—', target: roles[verdict.targetRole] ?? '—' };
}

export async function initSimulator({ bus, scene, lights, data }) {
  const $ = (id) => document.getElementById(`sim-${id}`);
  const inputs = Object.fromEntries(['bearing', 'heading', 'range', 'speed'].map((key) => [key, $(key)]));
  if (Object.values(inputs).some((input) => !input)) return { pending: true, classify: classifyEncounter };
  const events = new AbortController();
  const listen = (element, type, fn) => element?.addEventListener(type, fn, { signal: events.signal });
  const view = createEncounterView(scene);
  const state = {};
  let verdict;
  let active = false;
  const text = (id, value) => { if ($(id)) $(id).textContent = value; };
  const ownConfiguration = data?.entries.find((entry) => entry.id === 'power-50m-and-over');

  function update() {
    for (const [key, input] of Object.entries(inputs)) state[key] = Number(input.value);
    verdict = classifyEncounter({ relBearing: state.bearing, targetHeading: state.heading,
      range: state.range, targetSpeed: state.speed });
    text('bearing-out', degrees(state.bearing)); text('heading-out', degrees(state.heading));
    text('range-out', `${state.range} m`); text('speed-out', `${state.speed} kn`);
    for (const [key, unit] of Object.entries({ bearing: 'degrees relative', heading: 'degrees true', range: 'metres', speed: 'knots' }))
      inputs[key].setAttribute('aria-valuetext', `${state[key]} ${unit}`);
    text('rule', verdict.rule); text('situation', verdict.situation);
    if ($('verdict')) $('verdict').dataset.state = verdict.ownRole;
    const roles = roleLabels(verdict);
    text('own-role', roles.own); text('target-role', roles.target);
    text('aspect', `${degrees(verdict.aspectFromTarget)} on her`);
    const visible = $('visible-lights');
    if (visible) {
      visible.replaceChildren();
      if (!verdict.visibleLights.length) visible.textContent = 'none';
      else {
        const list = document.createElement('span');
        list.className = 'lamp-list';
        for (const light of verdict.visibleLights) {
          const tag = document.createElement('span');
          tag.className = 'lamp-tag';
          const dot = document.createElement('i');
          dot.className = 'lamp';
          dot.dataset.colour = light.colour;
          dot.setAttribute('aria-hidden', 'true');
          tag.append(dot, light.label);
          list.append(tag);
        }
        visible.append(list);
      }
    }
    text('bearing-trend', verdict.closing ? verdict.riskOfCollision ? 'closing — inside model CPA threshold' : 'closing'
      : verdict.rangeRate > 0.05 ? 'opening' : 'steady range');
    text('cpa', !Number.isFinite(verdict.tcpa) ? 'No relative motion'
      : verdict.tcpa > 0 ? `${Math.round(verdict.cpa)} m in ${formatTime(verdict.tcpa)}` : 'past CPA');
    const advice = $('advice');
    if (advice) {
      advice.replaceChildren();
      const paragraph = document.createElement('p'); paragraph.textContent = verdict.action; advice.append(paragraph);
      if (verdict.riskOfCollision) {
        const note = document.createElement('p');
        note.textContent = 'Predicted CPA is below the illustrative 120 m threshold. This is a teaching model, not a safe passing-distance rule.';
        advice.append(note);
      }
    }
    view?.render(state, verdict, { bearings: $('show-bearings')?.checked ?? true,
      vectors: $('show-vectors')?.checked ?? true });
    bus?.dispatchEvent(new CustomEvent('sim:classified', { detail: { verdict } }));
  }

  function frame() { if (active) view?.frame(state); }
  for (const input of Object.values(inputs)) listen(input, 'input', () => {
    document.querySelectorAll('[data-sim-preset]').forEach((button) => button.setAttribute('aria-pressed', 'false'));
    update(); frame();
  });
  document.querySelectorAll('[data-sim-preset]').forEach((button) => listen(button, 'click', () => {
    const preset = PRESETS[button.dataset.simPreset];
    if (!preset) return;
    for (const [key, value] of Object.entries(preset)) inputs[key].value = value;
    document.querySelectorAll('[data-sim-preset]').forEach((other) => other.setAttribute('aria-pressed', String(other === button)));
    update(); frame();
  }));
  for (const id of ['show-bearings', 'show-vectors']) listen($(id), 'change', update);
  listen($('show-sectors'), 'change', () => bus?.dispatchEvent(new CustomEvent('ui:set-arcs', {
    detail: { enabled: $('show-sectors').checked }
  })));
  listen(bus, 'scene:arcs', (event) => { if ($('show-sectors')) $('show-sectors').checked = event.detail.enabled; });
  if ($('show-sectors')) $('show-sectors').checked = document.getElementById('btn-arcs')?.getAttribute('aria-pressed') === 'true';
  function setActive(on) {
    active = on; view?.setActive(on);
    if (on) { lights?.setConfiguration?.(ownConfiguration); update(); frame(); }
  }
  listen(bus, 'mode:change', (event) => setActive(event.detail.mode === 'simulator'));
  update(); setActive(document.documentElement.dataset.mode === 'simulator');
  return {
    pending: false, classify: classifyEncounter,
    get verdict() { return verdict; }, get state() { return { ...state }; },
    set(next) {
      for (const [key, value] of Object.entries(next)) if (inputs[key] && Number.isFinite(value)) inputs[key].value = value;
      update(); frame(); return verdict;
    },
    dispose() { events.abort(); view?.dispose(); }
  };
}
