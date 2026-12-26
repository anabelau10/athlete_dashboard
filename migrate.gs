/**
 * One-off migration from the prep_app Sheet into the new schema.
 *
 * Paste alongside Code.gs in the NEW spreadsheet's Apps Script project, then:
 *   1. set LEGACY_SHEET_ID below
 *   2. Run > runMigrationDryRun   — reports to the log, writes nothing
 *   3. read the log, check anything listed under UNMAPPED
 *   4. Run > runMigrationCommit   — writes
 *
 * The source spreadsheet is opened read-only and is never modified.
 *
 * The old schema is one flat row shape, with `source`/`type` discriminating:
 *   id · source · date · type · blockName · duration · rpe · notes · taken
 *     · leftAnkle · rightAnkle · shoulder · loggedAt
 */

/**
 * The id of your old prep_app spreadsheet, taken from its URL:
 *   docs.google.com/spreadsheets/d/<THIS PART>/edit
 *
 * It lives here because the Apps Script Run button cannot pass arguments to a
 * function, so the two wrappers at the bottom of this file take none.
 * A spreadsheet id is not a secret on its own — the sheet is still protected by
 * Google account permissions — but this file is committed, so leave it blank
 * before pushing if you would rather it not be public.
 */
const LEGACY_SHEET_ID = '';

// prep_app tracked three areas. The new enum is wider, so these map across.
// 'shoulder' carried no side in the old app, so it maps to an unsided value
// rather than inventing a left or right.
const AREA_MAP = {
  leftankle:  'Ankle L',
  rightankle: 'Ankle R',
  shoulder:   'Shoulder'
};

// Session categories in prep_app, mapped to the four modalities.
// ASSUMPTION — verify against your own data before committing.
const MODALITY_MAP = {
  training:'pitch',  throw:'pitch',    pitch:'pitch',
  workout:'gym',     gym:'gym',        lift:'gym',
  cardio:'conditioning', bike:'conditioning', run:'conditioning',
  conditioning:'conditioning',
  morning:'mobility', evening:'mobility', foot:'mobility',
  mobility:'mobility', rehab:'mobility'
};

/**
 * Durations in prep_app are free text: '~18 min', '~65 min', '20:00–22:00',
 * 'Flexible', ''. Anything that cannot be parsed returns null so the session
 * is reported as unmapped rather than silently assigned a made-up duration.
 */
function parseDuration(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;

  // '20:00–22:00' or '19:45-22:00' (en dash or hyphen)
  const span = s.match(/(\d{1,2}):(\d{2})\s*[\u2013\u2014-]\s*(\d{1,2}):(\d{2})/);
  if (span) {
    let mins = (+span[3] * 60 + +span[4]) - (+span[1] * 60 + +span[2]);
    if (mins < 0) mins += 24 * 60;         // crosses midnight
    return mins;
  }

  // '~18 min', '65 min', '90min'
  const mm = s.match(/(\d+)\s*min/i);
  if (mm) return +mm[1];

  // '1.5 h', '2 hr'
  const hh = s.match(/([\d.]+)\s*h/i);
  if (hh) return Math.round(parseFloat(hh[1]) * 60);

  // bare number
  if (/^[~\s]*\d+(\.\d+)?$/.test(s)) return Math.round(parseFloat(s.replace(/[~\s]/g, '')));

  return null;
}

function normDate(raw) {
  if (raw instanceof Date) {
    return Utilities.formatDate(raw, Session.getScriptTimeZone(), 'yyyy-MM-dd');
  }
  const s = String(raw || '').trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const dmy = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);   // dd/mm/yyyy
  if (dmy) return dmy[3] + '-' + ('0' + dmy[2]).slice(-2) + '-' + ('0' + dmy[1]).slice(-2);
  return null;
}

// ---------------------------------------------------------------------------
// Run these two from the editor's function dropdown. They take no arguments,
// so they work with the Run button.
// ---------------------------------------------------------------------------
function runMigrationDryRun() {
  if (!LEGACY_SHEET_ID) throw new Error('Set LEGACY_SHEET_ID at the top of migrate.gs first');
  return migrateDryRun(LEGACY_SHEET_ID);
}

function runMigrationCommit() {
  if (!LEGACY_SHEET_ID) throw new Error('Set LEGACY_SHEET_ID at the top of migrate.gs first');
  return migrateCommit(LEGACY_SHEET_ID);
}

function migrateDryRun(sourceId) { return migrateLegacy(sourceId, false); }
function migrateCommit(sourceId) { return migrateLegacy(sourceId, true); }

function migrateLegacy(sourceId, commit) {
  if (!sourceId) throw new Error('Pass the old spreadsheet id, from its URL');

  const src = SpreadsheetApp.openById(sourceId);
  const out = { Sessions: [], Pain: [], Creatine: [], Blocks: [] };
  const unmapped = [];
  const seenIds = {};
  let scanned = 0;

  src.getSheets().forEach(function (sheet) {
    const values = sheet.getDataRange().getDisplayValues();
    if (values.length < 2) return;

    const headers = values[0].map(function (h) { return String(h || '').trim(); });
    const col = {};
    headers.forEach(function (h, i) { col[h.toLowerCase()] = i; });

    // Only tabs carrying the flat prep_app shape are considered.
    if (col['date'] === undefined) return;

    for (let r = 1; r < values.length; r++) {
      const row = values[r];
      if (row.join('') === '') continue;
      scanned++;

      const get = function (name) {
        const i = col[name];
        return i === undefined ? '' : row[i];
      };

      const date = normDate(get('date'));
      const id   = String(get('id') || '');
      const type = String(get('type') || '').toLowerCase().trim();
      const source = String(get('source') || '').toLowerCase().trim();

      if (!date) { unmapped.push(sheet.getName() + ' row ' + (r + 1) + ': unreadable date "' + get('date') + '"'); continue; }
      if (id && seenIds[id]) continue;        // the old app deduped on id
      if (id) seenIds[id] = true;

      // --- Creatine -------------------------------------------------------
      if (type === 'creatine' || source === 'creatine') {
        const notes = String(get('notes')).toLowerCase();
        const taken = String(get('taken')).toLowerCase();
        out.Creatine.push({
          date: date,
          taken: (taken === 'true' || notes === 'true') ? 'TRUE' : 'FALSE',
          dose_g: ''
        });
        continue;
      }

      // --- Pain: one source row expands to one row per painful area -------
      if (type === 'pain' || source === 'pain') {
        // prep_app stored 'morning' / 'evening' in notes for pain rows.
        const slot = String(get('notes') || '').toLowerCase().trim();
        const timeOfDay = (slot === 'morning' || slot === 'evening') ? slot : 'unspecified';
        let any = false;
        Object.keys(AREA_MAP).forEach(function (key) {
          const v = get(key);
          const n = (v === '' || v === null) ? null : Number(v);
          if (n === null || isNaN(n) || n <= 0) return;   // 0 means no pain, not missing
          any = true;
          out.Pain.push({
            date: date, time_of_day: timeOfDay, area: AREA_MAP[key],
            severity: n, quality: '', limits_training: '', notes: ''
          });
        });
        if (!any) continue;   // a pain row with all zeros carries no information
        continue;
      }

      // --- Sessions -------------------------------------------------------
      const rpe = get('rpe') === '' ? null : Number(get('rpe'));
      const mins = parseDuration(get('duration'));
      const blockName = String(get('blockname') || '');

      if (rpe !== null && !isNaN(rpe)) {
        if (mins === null) {
          unmapped.push(sheet.getName() + ' row ' + (r + 1) + ': rpe ' + rpe +
                        ' but duration "' + get('duration') + '" could not be parsed');
          continue;
        }
        out.Sessions.push({
          session_id: id || ('MIG-' + date + '-' + r),
          date: date,
          modality: MODALITY_MAP[type] || 'gym',
          label: blockName || type || 'Imported session',
          planned_minutes: '', planned_srpe: '',
          completed_minutes: mins, completed_srpe: rpe,
          status: 'completed',
          notes: 'imported from prep_app'
        });
        continue;
      }

      unmapped.push(sheet.getName() + ' row ' + (r + 1) + ': type "' + type +
                    '" source "' + source + '" — no rule matched');
    }
  });

  // ---- report ------------------------------------------------------------
  const lines = [
    'Scanned ' + scanned + ' rows across ' + src.getSheets().length + ' tabs of "' + src.getName() + '"',
    '',
    'Sessions : ' + out.Sessions.length,
    'Pain     : ' + out.Pain.length,
    'Creatine : ' + out.Creatine.length,
    'UNMAPPED : ' + unmapped.length
  ];
  if (out.Sessions.length) {
    const loads = out.Sessions.map(function (s) { return s.completed_minutes * s.completed_srpe; });
    const dates = out.Sessions.map(function (s) { return s.date; }).sort();
    lines.push('', 'Session dates ' + dates[0] + ' to ' + dates[dates.length - 1],
               'Total imported load ' + Math.round(loads.reduce(function (a, b) { return a + b; }, 0)) + ' AU');
  }
  if (unmapped.length) {
    lines.push('', '--- UNMAPPED (nothing written for these) ---');
    unmapped.slice(0, 40).forEach(function (u) { lines.push('  ' + u); });
    if (unmapped.length > 40) lines.push('  ...and ' + (unmapped.length - 40) + ' more');
  }

  if (!commit) {
    lines.unshift('DRY RUN — nothing written. Run runMigrationCommit when this looks right.', '');
    Logger.log(lines.join('\n'));
    return lines.join('\n');
  }

  // ---- write -------------------------------------------------------------
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  Object.keys(out).forEach(function (tab) {
    if (!out[tab].length) return;
    const sheet = ss.getSheetByName(tab);
    if (!sheet) throw new Error('Run setupSheet() first — missing tab ' + tab);
    const headers = SCHEMA[tab];
    const rows = out[tab].map(function (o) {
      return headers.map(function (h) { return o[h] === undefined ? '' : o[h]; });
    });
    sheet.getRange(sheet.getLastRow() + 1, 1, rows.length, headers.length).setValues(rows);
  });

  lines.unshift('COMMITTED.', '');
  Logger.log(lines.join('\n'));
  return lines.join('\n');
}
