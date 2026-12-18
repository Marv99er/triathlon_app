// Garmin-Abgleich über intervals.icu: holt die letzten Trainings und legt sie als Workouts an.
// Garmin Connect -> intervals.icu -> TriLog. Der API-Schlüssel liegt nur in localStorage auf diesem Gerät.
import { db, uuid } from './db.js';
import { toDateInputValue } from './utils.js';

const KEY_STORAGE = 'intervalsApiKey';
const IGNORED_STORAGE = 'intervalsIgnored';
const WINDOW_DAYS = 30;
const MIN_INTERVAL_MS = 60 * 1000;

// Nur diese intervals.icu-Typen werden übernommen (Kraft und der Rest bleiben bewusst draußen).
const SPORT_BY_TYPE = {
  Run: 'run', TrailRun: 'run', VirtualRun: 'run',
  Ride: 'bike', VirtualRide: 'bike', GravelRide: 'bike', MountainBikeRide: 'bike',
  EBikeRide: 'bike', EMountainBikeRide: 'bike',
  Swim: 'swim', OpenWaterSwim: 'swim',
};

let lastSyncAt = 0;

export function getApiKey() {
  try { return localStorage.getItem(KEY_STORAGE) || ''; } catch { return ''; }
}

export function setApiKey(value) {
  try {
    if (value) localStorage.setItem(KEY_STORAGE, value.trim());
    else localStorage.removeItem(KEY_STORAGE);
  } catch { /* Speicher nicht verfügbar */ }
}

function ignoredIds() {
  try { return JSON.parse(localStorage.getItem(IGNORED_STORAGE)) || []; } catch { return []; }
}

// Gelöschte Garmin-Trainings sollen beim nächsten Abgleich nicht wieder auftauchen.
export function ignoreIntervalsActivity(intervalsId) {
  if (!intervalsId) return;
  try {
    localStorage.setItem(IGNORED_STORAGE, JSON.stringify([...new Set([...ignoredIds(), intervalsId])]));
  } catch { /* Speicher nicht verfügbar */ }
}

// Fürs Backup: Nur die Liste gelöschter Garmin-Trainings wandert mit, der API-Schlüssel bewusst nicht.
export function exportIgnoredIds() {
  return ignoredIds();
}

// Beim Import mit der vorhandenen Liste vereinen, damit nichts verloren geht.
export function importIgnoredIds(list) {
  if (!Array.isArray(list)) return;
  const valid = list.filter(id => typeof id === 'string' && id.length > 0 && id.length <= 64).slice(0, 10000);
  try {
    localStorage.setItem(IGNORED_STORAGE, JSON.stringify([...new Set([...ignoredIds(), ...valid])]));
  } catch { /* Speicher nicht verfügbar */ }
}

export function mapActivity(a) {
  const sportType = SPORT_BY_TYPE[a.type];
  if (!sportType || !a.id || !a.start_date_local || !(a.moving_time > 0)) return null;
  const date = new Date(a.start_date_local);
  if (isNaN(date.getTime())) return null;
  return {
    intervalsId: String(a.id),
    sportType,
    date: date.toISOString(),
    durationSeconds: Math.round(a.moving_time),
    distanceKm: a.distance > 0 ? Math.round(a.distance / 10) / 100 : null,
    avgHeartRate: a.average_heartrate ? Math.round(a.average_heartrate) : null,
    maxHeartRate: a.max_heartrate ? Math.round(a.max_heartrate) : null,
  };
}

// Überschreibt nur die gemessenen Werte; Notizen und RPE bleiben unangetastet.
function applyMeasured(workout, m) {
  let changed = false;
  for (const field of ['date', 'durationSeconds', 'distanceKm', 'avgHeartRate', 'maxHeartRate']) {
    if (workout[field] !== m[field]) { workout[field] = m[field]; changed = true; }
  }
  return changed;
}

// Reine Funktion: liefert die Workouts, die gespeichert werden müssen.
export function mergeActivities(activities, workouts, ignored = []) {
  const linked = new Map(workouts.filter(w => w.intervalsId).map(w => [w.intervalsId, w]));
  const claimed = new Set();
  const toSave = [];
  const pending = [];

  for (const m of activities.map(mapActivity)) {
    if (!m || ignored.includes(m.intervalsId)) continue;
    const existing = linked.get(m.intervalsId);
    if (existing) {
      claimed.add(existing.id);
      if (applyMeasured(existing, m)) toSave.push(existing);
    } else {
      pending.push(m);
    }
  }

  for (const m of pending) {
    const day = toDateInputValue(m.date);
    const target = workouts
      .filter(w => !w.intervalsId && !claimed.has(w.id) && w.sportType === m.sportType && toDateInputValue(w.date) === day)
      .sort((a, b) => Math.abs(a.durationSeconds - m.durationSeconds) - Math.abs(b.durationSeconds - m.durationSeconds))[0];

    if (target) {
      claimed.add(target.id);
      applyMeasured(target, m);
      target.intervalsId = m.intervalsId;
      toSave.push(target);
    } else {
      toSave.push({
        id: uuid(), strengthExercises: [], routineName: null, bodyWeightKg: null, rpe: null, notes: null,
        ...m,
      });
    }
  }
  return toSave;
}

// Rückgabe: { status: 'ok' | 'no-key' | 'skipped', changed } – wirft bei Netz-/Zugriffsfehlern.
export async function syncIntervals({ force = false } = {}) {
  const key = getApiKey();
  if (!key) return { status: 'no-key', changed: 0 };
  if (!force && Date.now() - lastSyncAt < MIN_INTERVAL_MS) return { status: 'skipped', changed: 0 };
  lastSyncAt = Date.now();

  const day = 24 * 3600 * 1000;
  const oldest = toDateInputValue(Date.now() - WINDOW_DAYS * day);
  const newest = toDateInputValue(Date.now() + day);
  const res = await fetch(`https://intervals.icu/api/v1/athlete/0/activities?oldest=${oldest}&newest=${newest}`, {
    headers: { Authorization: 'Basic ' + btoa('API_KEY:' + key) },
  });
  if (res.status === 401 || res.status === 403) throw new Error('auth');
  if (!res.ok) throw new Error('http ' + res.status);

  const activities = await res.json();
  const toSave = mergeActivities(activities, await db.getAll('workouts'), ignoredIds());
  for (const workout of toSave) await db.put('workouts', workout);

  // Danach Krafteinheiten in die andere Richtung senden (neue, geänderte, beim ersten Mal alle).
  const pushed = await pushStrength();
  return { status: 'ok', changed: toSave.length, pushed };
}

// ---------- Krafttraining an intervals.icu senden ----------
// Kraft wird in TriLog wie ein Tagebuch eingetragen und nicht mit der Uhr aufgezeichnet.
// Damit intervals.icu (und HealthZent) sie trotzdem kennt, schicken wir jede Krafteinheit
// als manuelle Aktivität "WeightTraining" dorthin. Die TriLog-ID wird als external_id
// mitgegeben: intervals.icu aktualisiert dann eine schon vorhandene Einheit, statt sie
// doppelt anzulegen. Zurück nach TriLog kommt sie nicht, weil der Abgleich oben
// WeightTraining bewusst ignoriert.

const EXTERNAL_PREFIX = 'trilog-';
const PUSH_BATCH = 50;

function pad(n) { return String(n).padStart(2, '0'); }

// intervals.icu erwartet die lokale Startzeit ohne Zeitzone, z. B. 2026-12-18T06:15:00
export function localIso(dateLike) {
  const d = new Date(dateLike);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function formatSets(sets) {
  return sets.map(s => {
    const reps = s.reps != null ? `${s.reps}` : '?';
    return s.weightKg != null ? `${reps} x ${String(s.weightKg).replace('.', ',')} kg` : `${reps} Wdh.`;
  }).join(', ');
}

// Reine Funktion: TriLog-Krafteinheit -> intervals.icu-Aktivität
export function strengthToActivity(w) {
  const exercises = [...(w.strengthExercises || [])].sort((a, b) => a.order - b.order);
  const lines = exercises.map(ex => `${ex.name}: ${formatSets(ex.sets || [])}`);
  if (w.notes) lines.push('', w.notes);
  const activity = {
    external_id: EXTERNAL_PREFIX + w.id,
    type: 'WeightTraining',
    name: w.routineName || 'Krafttraining',
    start_date_local: localIso(w.date),
    moving_time: Math.max(60, Math.round(w.durationSeconds || 0)),
    elapsed_time: Math.max(60, Math.round(w.durationSeconds || 0)),
    description: lines.join('\n') + '\n\n(aus TriLog)',
  };
  // Mit RPE kann intervals.icu eine Trainingsbelastung berechnen (Session-RPE x Minuten).
  if (Number.isInteger(w.rpe) && w.rpe >= 1 && w.rpe <= 10) activity.icu_rpe = w.rpe;
  return activity;
}

// Ein Fingerabdruck des gesendeten Inhalts: ändert sich die Einheit, wird sie neu gesendet.
function fingerprint(activity) {
  return JSON.stringify(activity);
}

// Reine Funktion: Welche Krafteinheiten müssen (neu) gesendet werden?
export function strengthToPush(workouts) {
  return workouts
    .filter(w => w.sportType === 'strength' && w.date && !w.intervalsId)
    .map(w => ({ workout: w, activity: strengthToActivity(w) }))
    .filter(({ workout, activity }) => workout.intervalsPushed !== fingerprint(activity));
}

function authHeaders(key, json = false) {
  const h = { Authorization: 'Basic ' + btoa('API_KEY:' + key) };
  if (json) h['Content-Type'] = 'application/json';
  return h;
}

const TRILOG_MARK = '(aus TriLog)';

// Kennung, an der wir eine von TriLog gesendete Einheit in intervals.icu wiedererkennen.
// Bevorzugt die external_id; fehlt sie, Startzeit + Name (nur bei Einheiten mit TriLog-Vermerk).
export function trilogKey(a) {
  if (a.type !== 'WeightTraining') return null;
  if (a.external_id && a.external_id.startsWith(EXTERNAL_PREFIX)) return a.external_id;
  if ((a.description || '').includes(TRILOG_MARK)) return `${a.start_date_local}|${a.name}`;
  return null;
}

// Reine Funktion: findet doppelte TriLog-Krafteinheiten. Die älteste (kleinste ID) bleibt,
// alle weiteren mit derselben Kennung werden als Dubletten zurückgegeben.
export function findStrengthDuplicates(activities) {
  const groups = new Map();
  for (const a of activities) {
    const k = trilogKey(a);
    if (!k) continue;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(a);
  }
  const byId = (x, y) => String(x.id).localeCompare(String(y.id), undefined, { numeric: true });
  const duplicates = [];
  for (const list of groups.values()) {
    if (list.length > 1) duplicates.push(...list.sort(byId).slice(1));
  }
  return duplicates;
}

async function fetchActivities(key, oldest, newest) {
  const res = await fetch(`https://intervals.icu/api/v1/athlete/0/activities?oldest=${oldest}&newest=${newest}`, {
    headers: authHeaders(key),
  });
  if (res.status === 401 || res.status === 403) throw new Error('auth');
  if (!res.ok) throw new Error('http ' + res.status);
  return res.json();
}

function dateRange(workouts) {
  const day = 24 * 3600 * 1000;
  const times = workouts.map(w => new Date(w.date).getTime()).filter(t => !isNaN(t));
  return {
    oldest: toDateInputValue(Math.min(...times) - day),
    newest: toDateInputValue(Math.max(...times) + day),
  };
}

// Es darf immer nur ein Sendevorgang gleichzeitig laufen. Zwei parallele Aufrufe (z. B. Abgleich
// beim Öffnen und "Jetzt abgleichen") haben beim ersten Senden Dubletten erzeugt.
let pushRunning = null;
let pushAgain = false;

export function pushStrength() {
  if (pushRunning) { pushAgain = true; return pushRunning; }
  pushRunning = (async () => {
    let sent = 0;
    do {
      pushAgain = false;
      sent += await pushStrengthOnce();
    } while (pushAgain);
    return sent;
  })().finally(() => { pushRunning = null; });
  return pushRunning;
}

// Sendet alle neuen oder geänderten Krafteinheiten. Vorher wird in intervals.icu nachgeschaut,
// was dort schon liegt: Vorhandenes wird aktualisiert (PUT), nur wirklich Neues angelegt.
async function pushStrengthOnce() {
  const key = getApiKey();
  if (!key) return 0;
  const pending = strengthToPush(await db.getAll('workouts'));
  if (!pending.length) return 0;

  const { oldest, newest } = dateRange(pending.map(p => p.workout));
  const remote = await fetchActivities(key, oldest, newest);
  const remoteByKey = new Map();
  for (const a of remote) {
    const k = trilogKey(a);
    if (k && !remoteByKey.has(k)) remoteByKey.set(k, a.id);
  }

  let sent = 0;
  const toCreate = [];
  for (const p of pending) {
    const existingId = remoteByKey.get(p.activity.external_id)
      || remoteByKey.get(`${p.activity.start_date_local}|${p.activity.name}`)
      || p.workout.intervalsPushedId;
    if (existingId) {
      const res = await fetch(`https://intervals.icu/api/v1/activity/${encodeURIComponent(existingId)}`, {
        method: 'PUT', headers: authHeaders(key, true), body: JSON.stringify(p.activity),
      });
      if (res.status === 401 || res.status === 403) throw new Error('auth');
      if (res.ok) {
        p.workout.intervalsPushed = fingerprint(p.activity);
        p.workout.intervalsPushedId = String(existingId);
        await db.put('workouts', p.workout);
        sent += 1;
        continue;
      }
      // Gibt es sie dort nicht mehr (z. B. von Hand gelöscht), wird sie neu angelegt.
    }
    toCreate.push(p);
  }

  for (let i = 0; i < toCreate.length; i += PUSH_BATCH) {
    const batch = toCreate.slice(i, i + PUSH_BATCH);
    const res = await fetch('https://intervals.icu/api/v1/athlete/0/activities/manual/bulk', {
      method: 'POST', headers: authHeaders(key, true), body: JSON.stringify(batch.map(p => p.activity)),
    });
    if (res.status === 401 || res.status === 403) throw new Error('auth');
    if (!res.ok) throw new Error('http ' + res.status);
    const created = await res.json().catch(() => []);
    const idByExternal = new Map((Array.isArray(created) ? created : []).map(a => [a.external_id, a.id]));
    for (const { workout, activity } of batch) {
      workout.intervalsPushed = fingerprint(activity);
      const remoteId = idByExternal.get(activity.external_id);
      if (remoteId) workout.intervalsPushedId = String(remoteId);
      await db.put('workouts', workout);
      sent += 1;
    }
  }
  return sent;
}

// Sucht Dubletten in intervals.icu, ohne etwas zu ändern. Rückgabe: Liste zum Anzeigen.
export async function listStrengthDuplicates() {
  const key = getApiKey();
  if (!key) return [];
  const strength = (await db.getAll('workouts')).filter(w => w.sportType === 'strength' && w.date);
  if (!strength.length) return [];
  const { oldest, newest } = dateRange(strength);
  return findStrengthDuplicates(await fetchActivities(key, oldest, newest));
}

// Löscht die übergebenen Dubletten in intervals.icu. Rückgabe: Anzahl gelöschter Einheiten.
export async function deleteStrengthDuplicates(duplicates) {
  const key = getApiKey();
  let deleted = 0;
  for (const a of duplicates) {
    const res = await fetch(`https://intervals.icu/api/v1/activity/${encodeURIComponent(a.id)}`, {
      method: 'DELETE', headers: authHeaders(key),
    });
    if (res.ok) deleted += 1;
  }
  // Verweise in TriLog auf gelöschte Dubletten entfernen, damit beim nächsten Senden die
  // verbliebene Einheit gefunden und aktualisiert wird.
  const gone = new Set(duplicates.map(a => String(a.id)));
  for (const w of await db.getAll('workouts')) {
    if (w.intervalsPushedId && gone.has(w.intervalsPushedId)) {
      delete w.intervalsPushedId;
      await db.put('workouts', w);
    }
  }
  return deleted;
}

// Beim Löschen in TriLog auch in intervals.icu entfernen. Fehler sind hier nicht schlimm.
export async function deletePushedStrength(workout) {
  const key = getApiKey();
  if (!key || !workout?.intervalsPushedId) return;
  try {
    await fetch(`https://intervals.icu/api/v1/activity/${encodeURIComponent(workout.intervalsPushedId)}`, {
      method: 'DELETE',
      headers: { Authorization: 'Basic ' + btoa('API_KEY:' + key) },
    });
  } catch { /* offline: dann bleibt sie in intervals.icu stehen */ }
}
