import { ARCS } from './navigation.js';

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => [...document.querySelectorAll(sel)];

export function initCatalogue({ data, lights, bus, selectedId: initialId, onSelect }) {
  const catalogue = {
    list: $('#catalogue'),
    empty: $('#catalogue-empty'),
    search: $('#catalogue-search'),
    title: $('#detail-title'),
    rule: $('#detail-rule'),
    body: $('#detail-body'),
    lights: $('#detail-lights')
  };

  if (!catalogue.list || !data?.entries?.length) return;

  let filterRule = 'all';
  let query = '';
  let selectedId = initialId ?? null;

  const arcLabel = (l) =>
    typeof l.arc === 'number' ? `${l.arc}°` : `${ARCS[l.arc] ?? '?'}°`;

  /** A lamp dot in a light's real colour; flashing lights are drawn hollow. */
  function lamp(colour, flashing = false) {
    const dot = document.createElement('i');
    dot.className = 'lamp';
    dot.dataset.colour = colour;
    if (flashing) dot.dataset.flashing = 'true';
    return dot;
  }

  function matches(entry) {
    if (filterRule !== 'all' && String(entry.rule.number) !== filterRule) return false;
    if (!query) return true;
    const hay = `${entry.name} ${entry.summary ?? ''} ${entry.category} ${entry.rule.citation}`;
    return hay.toLowerCase().includes(query);
  }

  function render() {
    const visible = data.entries.filter(matches);
    catalogue.list.replaceChildren();

    if (!visible.length) {
      const li = document.createElement('li');
      li.className = 'catalogue__empty';
      li.textContent = 'No configuration matches that filter.';
      catalogue.list.append(li);
      return;
    }

    for (const entry of visible) {
      const li = document.createElement('li');

      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'catalogue__item';
      btn.setAttribute('role', 'option');
      btn.setAttribute('aria-selected', String(entry.id === selectedId));
      btn.dataset.entryId = entry.id;
      btn.tabIndex = entry.id === selectedId || (!visible.some((e) => e.id === selectedId) && entry === visible[0]) ? 0 : -1;

      const text = document.createElement('span');
      const name = document.createElement('span');
      name.className = 'catalogue__name';
      name.textContent = entry.name;
      const meta = document.createElement('span');
      meta.className = 'catalogue__meta';
      const lamps = document.createElement('span');
      lamps.className = 'lamps';
      lamps.setAttribute('aria-hidden', 'true');
      for (const l of entry.lights) lamps.append(lamp(l.colour, l.flashing));
      const count = document.createElement('span');
      count.textContent = `${entry.lights.length} light${entry.lights.length === 1 ? '' : 's'}` +
        (entry.dayShapes?.length ? ` · ${entry.dayShapes.length} shape${entry.dayShapes.length === 1 ? '' : 's'}` : '');
      meta.append(lamps, count);
      text.append(name, meta);

      const rule = document.createElement('span');
      rule.className = 'catalogue__rule';
      rule.textContent = `R${entry.rule.number}`;

      btn.append(text, rule);
      btn.addEventListener('click', () => select(entry.id));
      li.append(btn);
      catalogue.list.append(li);
    }
  }

  function select(id) {
    const entry = data.entries.find((e) => e.id === id);
    if (!entry) return;
    selectedId = id;

    $$('.catalogue__item').forEach((el) => {
      const active = el.dataset.entryId === id;
      el.setAttribute('aria-selected', String(active));
      el.tabIndex = active ? 0 : -1;
    });

    // Drive the 3D scene.
    lights?.setConfiguration?.(entry);

    // Detail panel.
    if (catalogue.title) catalogue.title.textContent = entry.name;
    if (catalogue.rule) catalogue.rule.textContent = entry.rule.citation;

    const placeholder = catalogue.body?.querySelector('.placeholder');
    if (placeholder) placeholder.remove();

    let summary = catalogue.body?.querySelector('.detail-summary');
    if (!summary && catalogue.body) {
      summary = document.createElement('p');
      summary.className = 'detail-summary';
      catalogue.body.prepend(summary);
    }
    if (summary) summary.textContent = entry.summary ?? '';

    if (catalogue.lights) {
      catalogue.lights.hidden = false;
      catalogue.lights.replaceChildren();

      for (const l of entry.lights) {
        const row = document.createElement('div');
        row.className = 'lightlist__row';

        const swatch = lamp(l.colour, l.flashing);
        swatch.classList.add('lightlist__swatch');
        swatch.setAttribute('aria-hidden', 'true');

        const dt = document.createElement('dt');
        dt.className = 'lightlist__name';
        dt.textContent = l.label ?? l.id;

        const dd = document.createElement('dd');
        dd.className = 'lightlist__arc';
        dd.textContent = arcLabel(l);
        dd.title = `${l.position ?? ''} — ${l.rule ?? ''}`;

        row.append(swatch, dt, dd);
        catalogue.lights.append(row);
      }

      for (const s of entry.dayShapes ?? []) {
        const row = document.createElement('div');
        row.className = 'lightlist__row';

        const swatch = lamp('shape');
        swatch.classList.add('lightlist__swatch');
        swatch.setAttribute('aria-hidden', 'true');

        const dt = document.createElement('dt');
        dt.className = 'lightlist__name';
        dt.textContent = `${s.count > 1 ? `${s.count} × ` : ''}${s.shape === 'flag-a' ? 'Code flag A replica' : s.shape}` +
          (s.arrangement ? ` (${s.arrangement})` : '');

        const dd = document.createElement('dd');
        dd.className = 'lightlist__arc';
        dd.textContent = s.rule ?? '';

        row.append(swatch, dt, dd);
        catalogue.lights.append(row);
      }
    }

    onSelect?.(entry.id);
    bus.dispatchEvent(new CustomEvent('catalogue:select', { detail: { entry } }));
  }

  catalogue.search?.addEventListener('input', () => {
    query = catalogue.search.value.trim().toLowerCase();
    render();
  });

  $$('[data-rule-filter]').forEach((chip) => {
    chip.addEventListener('click', () => {
      filterRule = chip.dataset.ruleFilter;
      $$('[data-rule-filter]').forEach((c) => {
        c.setAttribute('aria-pressed', String(c === chip));
      });
      render();
    });
  });

  catalogue.list.addEventListener('keydown', (event) => {
    const buttons = [...catalogue.list.querySelectorAll('[role="option"]')];
    const index = buttons.indexOf(document.activeElement);
    if (index < 0) return;
    const next = { ArrowDown: (index + 1) % buttons.length,
      ArrowUp: (index - 1 + buttons.length) % buttons.length,
      Home: 0, End: buttons.length - 1 }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    select(buttons[next].dataset.entryId);
    buttons[next].focus();
  });

  catalogue.empty?.remove();
  render();
  select(data.entries.find((e) => e.id === initialId)?.id ??
    data.entries.find((e) => e.id === 'power-50m-and-over')?.id ?? data.entries[0].id);

  return { select, get selectedId() { return selectedId; } };
}

