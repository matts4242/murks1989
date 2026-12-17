// The feedback foundation in the page (feedback.ts has the model): the one manager, the sound and
// vibration presenters every layout goes through, and the HTML both layouts share for the
// settings and the filters of the event history. desktop.ts and mobile.ts decide where alerts
// stand on screen; render.ts draws the pulses on the map.

import {
  CATEGORIES, CATEGORY_LABEL, FeedbackAudio, FeedbackManager, Haptics, INTENSITY_LABEL, ORDER_STAGE_LABEL, SEVERITIES, SEVERITY_LABEL, SEVERITY_RANK, VOLUME_KEYS, VOLUME_LABEL,
  type AudioCue, type Category, type FeedbackEvent, type HapticCue, type HistoryFilter, type Intensity, type OrderStatus, type Severity, type StorageLike,
} from './feedback.ts';
import { escapeHtml } from './app.ts';

function storage(): StorageLike | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null; // storage blocked: the settings last for this visit
  }
}

export const feedback = new FeedbackManager({ storage: storage() });
export const audio = new FeedbackAudio(() => feedback.prefs);
export const haptics = new Haptics(() => feedback.prefs);

// Sound and vibration for every event, in one place.
feedback.onEvent((e) => {
  if (e.channels.audio) audio.play(e.audio);
  if (e.channels.haptic) haptics.play(e.haptic);
});

// The player's own actions: a vibration, and a click for a selection, whatever the alert
// intensity. (An order's radio tone comes with the answer, "order sent", not the button.)
export function haptic(cue: HapticCue): void {
  haptics.play(cue);
  if (cue === 'select') audio.play('click');
}

// Sound may only start after a gesture: the first tap, click or key makes it.
let started = false;
export function startFeedback(): void {
  if (started || typeof window === 'undefined') return;
  started = true;
  // A touch counts as a gesture only when it ends (pointerup, touchend, click; iOS Safari in
  // particular), so those unlock too; each keeps resuming the context until it runs.
  const unlock = () => audio.unlock();
  for (const type of ['pointerdown', 'pointerup', 'touchend', 'click', 'keydown']) window.addEventListener(type, unlock, { capture: true });
  (window as unknown as { murksFeedback: FeedbackManager }).murksFeedback = feedback; // tests and the console
}

// ---- alerts ------------------------------------------------------------------------------

// "Critical", "Urgent" ...: written on the alert so the severity never rests on colour alone.
export function severityTag(e: FeedbackEvent | undefined): string {
  if (!e || e.severity === 'routine' || e.severity === 'info') return '';
  return `<b class="sev">${SEVERITY_LABEL[e.severity]}</b>`;
}

function confidenceTag(e: FeedbackEvent | undefined): string {
  if (e?.confidence === 'stale') return ' <i class="conf">last known position</i>';
  if (e?.confidence === 'suspected') return ' <i class="conf">suspected</i>';
  return '';
}

// One alert or history line: the time, the severity in words, the text, how sure, repeats.
export function eventHtml(text: string, clock: string | undefined, e: FeedbackEvent | undefined): string {
  return `${clock ? `<span class="t">${escapeHtml(clock.slice(-5))}</span>` : ''}${severityTag(e)}${escapeHtml(text)}${confidenceTag(e)}${e && e.count > 1 ? ` <i class="rep">×${e.count}</i>` : ''}`;
}

export function eventClass(e: FeedbackEvent | undefined, notice?: boolean, pause?: boolean): string {
  const c = e ? `sev-${e.severity}` : '';
  return `${c}${notice ? ' notice' : pause ? ' pause' : ''}`.trim();
}

// How long an alert stays: critical ones stay until dismissed (or 30 s), urgent longer than the rest.
export function alertMs(e: FeedbackEvent | undefined, base: number): number {
  if (e?.severity === 'critical') return 30000;
  if (e?.severity === 'urgent') return base * 1.8;
  return base;
}

// ---- the event history -------------------------------------------------------------------

export const historyFilter: HistoryFilter = { category: 'all', min: 'info' };

export function historyFilterHtml(): string {
  const cat = `<select data-fb-filter="category" aria-label="Category"><option value="all">All kinds</option>${CATEGORIES.map((c) => `<option value="${c}"${historyFilter.category === c ? ' selected' : ''}>${CATEGORY_LABEL[c]}</option>`).join('')}</select>`;
  const sev = `<select data-fb-filter="min" aria-label="Severity"><option value="info">Every severity</option>${SEVERITIES.filter((s) => s !== 'info').map((s) => `<option value="${s}"${historyFilter.min === s ? ' selected' : ''}>${SEVERITY_LABEL[s]}${s === 'critical' ? '' : ' and up'}</option>`).join('')}</select>`;
  return `<div class="fb-filter">${cat}${sev}</div>`;
}

// Whether a line of the history passes the filter (notices with no event pass "every").
export function passesFilter(e: FeedbackEvent | undefined): boolean {
  if (!e) return historyFilter.category === 'all' && historyFilter.min === 'info';
  return SEVERITY_RANK[e.severity] >= SEVERITY_RANK[historyFilter.min] && (historyFilter.category === 'all' || e.category === historyFilter.category);
}

// A filter changed (a <select> in the history): true when it was one.
export function filterChange(el: HTMLElement): boolean {
  const f = (el as HTMLSelectElement).dataset?.fbFilter;
  if (!f) return false;
  const v = (el as HTMLSelectElement).value;
  if (f === 'category') historyFilter.category = v as Category | 'all';
  else historyFilter.min = v as Severity;
  return true;
}

// ---- order lifecycle on the unit ---------------------------------------------------------

export function orderStatus(unit: number): OrderStatus | undefined {
  return feedback.orderStatus(unit);
}

export function stageText(s: OrderStatus): string {
  if (s.stage === 'failed' && s.why) {
    if (/halts/.test(s.why)) return 'halted: insist?';
    if (s.why === 'falling back') return 'order overtaken: falling back';
  }
  return ORDER_STAGE_LABEL[s.stage];
}

// ---- settings ----------------------------------------------------------------------------

const onOff = (key: string, on: boolean, label: string, hint = '') =>
  `<button class="fb-toggle${on ? ' on' : ''}" data-fb="${key}" aria-pressed="${on}"><b>${label}</b><span>${on ? 'On' : 'Off'}</span>${hint ? `<small>${hint}</small>` : ''}</button>`;

export function settingsHtml(): string {
  const p = feedback.prefs;
  const vib = haptics.supported();
  return `<div class="fb-settings">
    <p class="fb-note">Alerts, sound and vibration. Everything is kept in Reports whatever is set here.</p>
    <div class="fb-grid">
      ${onOff('visual', p.visual, 'Alerts on screen', 'and pulses on the map')}
      ${onOff('audio', p.audio, 'Sound', 'radio tones')}
      ${onOff('haptic', p.haptic, 'Vibration', vib ? '' : 'not on this device')}
      ${onOff('mute', p.mute, 'Mute', 'all sound, now')}
    </div>
    <div class="fb-h">Alert me about</div>
    <div class="fb-grid fb-three" role="radiogroup">${(['all', 'important', 'critical'] as Intensity[]).map((i) => `<button class="fb-choice${p.intensity === i ? ' on' : ''}" role="radio" aria-checked="${p.intensity === i}" data-fb-intensity="${i}">${INTENSITY_LABEL[i]}</button>`).join('')}</div>
    <div class="fb-grid">${onOff('reduceRepeats', p.reduceRepeats, 'Fewer repeats', `the same again within ${Math.round(feedback.cooldownMs / 1000)} s is not alerted`)}</div>
    <div class="fb-h">Volume</div>
    ${VOLUME_KEYS.map((k) => `<label class="fb-vol"><span>${VOLUME_LABEL[k]}</span><input type="range" min="0" max="100" step="5" value="${Math.round(p.volume[k] * 100)}" data-fb-vol="${k}" aria-label="${VOLUME_LABEL[k]} volume"><output>${Math.round(p.volume[k] * 100)}</output></label>`).join('')}
    <div class="fb-grid"><button class="fb-choice" data-fb-test="ack">Test: order received</button><button class="fb-choice" data-fb-test="contact">Test: contact</button><button class="fb-choice" data-fb-test="critical">Test: critical</button></div>
    ${p.audio && !p.mute && !audio.available() ? '<p class="fb-note">Sound starts after your first tap or key.</p>' : ''}
  </div>`;
}

// A button of the settings: true when it was one (the caller redraws the settings).
export function settingsButton(b: HTMLElement): boolean {
  const d = b.dataset;
  if (d.fb) {
    const key = d.fb as 'visual' | 'audio' | 'haptic' | 'mute' | 'reduceRepeats';
    feedback.setPrefs({ [key]: !feedback.prefs[key] });
    audio.unlock();
    audio.refresh();
    if (key === 'haptic' && feedback.prefs.haptic) haptics.play('select');
    return true;
  }
  if (d.fbIntensity) {
    feedback.setPrefs({ intensity: d.fbIntensity as Intensity });
    return true;
  }
  if (d.fbTest) {
    audio.unlock();
    const cue = d.fbTest as AudioCue;
    audio.play(cue);
    haptics.play(cue as HapticCue);
    return true;
  }
  return false;
}

// A volume slider moved: true when it was one.
export function settingsInput(el: HTMLElement): boolean {
  const k = (el as HTMLInputElement).dataset?.fbVol as (typeof VOLUME_KEYS)[number] | undefined;
  if (!k) return false;
  const v = Number((el as HTMLInputElement).value) / 100;
  feedback.setPrefs({ volume: { [k]: v } });
  const out = el.parentElement?.querySelector('output');
  if (out) out.textContent = String(Math.round(v * 100));
  audio.refresh();
  return true;
}

export { SEVERITY_LABEL };
