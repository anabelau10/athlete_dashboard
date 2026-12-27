/**
 * Athlete dashboard — Google Sheets back end
 * Deploy: Extensions > Apps Script, paste, then Deploy > New deployment > Web app
 *   Execute as: Me
 *   Who has access: Anyone
 * The /exec URL is a capability credential. Never commit it.
 *
 * Before first use:
 *   1. Project Settings > Script Properties > add SHARED_SECRET = <long random string>
 *   2. Run setupSheet() once from the editor to create tabs and headers
 */

// ---------------------------------------------------------------------------
// SCHEMA — single source of truth. Column order here defines the Sheet.
// sRPE is CR-10 (0-10). Dates are YYYY-MM-DD strings, stored as text so that
// Sheets cannot silently reinterpret them by locale or timezone.
// ---------------------------------------------------------------------------
const SCHEMA = {
  Blocks: ['block_id', 'name', 'start_date', 'end_date', 'phase', 'intent',
           'target_weekly_load_au', 'notes'],

  Sessions: ['session_id', 'date', 'modality', 'label', 'planned_minutes',
             'planned_srpe', 'completed_minutes', 'completed_srpe', 'status',
             'notes'],

  Checkins: ['date', 'submitted_at', 'sleep_hours', 'sleep_quality', 'energy',
             'soreness', 'stress', 'hrv_sdnn_ms', 'resting_hr_bpm', 'illness',
             'notes', 'source'],

  // time_of_day preserves the morning/evening split used by prep_app. Morning
  // pain on waking and evening pain after load are different measurements, so
  // collapsing them to one value per day would discard half the history.
  Pain: ['date', 'time_of_day', 'area', 'severity', 'quality', 'limits_training', 'notes'],

  Tests: ['date', 'test_id', 'value', 'units', 'conditions', 'notes'],

  Gates: ['gate_id', 'name', 'category', 'test_id', 'operator',
          'criterion_value', 'units', 'target_date', 'standard_source'],

  Competitions: ['comp_id', 'name', 'start_date', 'end_date', 'priority',
                 'travel_start', 'travel_end', 'location', 'timezone', 'type',
                 'date_status'],

  Creatine: ['date', 'taken', 'dose_g'],

  // Written by the Apple Health Shortcut. Kept separate from Checkins so an
  // automated push can never overwrite something entered by hand.
  HealthDaily: ['date', 'hrv_sdnn_ms', 'resting_hr_bpm', 'sleep_asleep_minutes',
                'sleep_inbed_minutes', 'steps', 'workout_minutes', 'hk_types',
                'received_at', 'source']
};

// Tabs where a later write replaces the earlier row matching these columns,
// rather than appending a duplicate.
//
// Sessions key on session_id, not date, because more than one session per day
// is normal. Keying them at all matters: a client retry after a lost response
// would otherwise append the same session twice and inflate the load figures.
// Every write is therefore idempotent.
const UPSERT_KEYS = {
  Checkins:    ['date'],
  HealthDaily: ['date'],
  Creatine:    ['date'],
  Pain:        ['date', 'time_of_day', 'area'],
  Sessions:    ['session_id']
};

const DATE_COLUMNS = ['date', 'start_date', 'end_date', 'travel_start',
                      'travel_end', 'target_date'];

// ---------------------------------------------------------------------------
// Setup
// ---------------------------------------------------------------------------

/**
 * The target spreadsheet.
 *
 * Works for a script bound to a Sheet (Extensions > Apps Script) and for a
 * standalone script, where getActiveSpreadsheet() returns null. In the
 * standalone case, add a SPREADSHEET_ID script property holding the id from
 * your sheet's URL: docs.google.com/spreadsheets/d/<THIS PART>/edit
 *
 * The id is not a credential on its own — the sheet is still protected by
 * Google account permissions — but it lives in Script Properties rather than
 * in this file, which is committed to a public repository.
 */
function getSS() {
  const active = SpreadsheetApp.getActiveSpreadsheet();
  if (active) return active;

  const id = PropertiesService.getScriptProperties().getProperty('SPREADSHEET_ID');
  if (!id) {
    throw new Error(
      'This script is not attached to a spreadsheet. Either (a) open your Sheet ' +
      'and use Extensions > Apps Script so the script is bound to it, or (b) add ' +
      'a script property named SPREADSHEET_ID containing the id from your sheet ' +
      'URL (the part between /d/ and /edit).');
  }
  return SpreadsheetApp.openById(id);
}

/**
 * Generates the shared secret and stores it in Script Properties, then prints
 * it once to the execution log for you to paste into the dashboard.
 *
 * Doing it here rather than in a terminal means the secret never passes through
 * a shell history, a chat, or this repository.
 *
 * Apps Script exposes no cryptographic RNG. Utilities.getUuid() returns a
 * type-4 UUID, which is the strongest source readily available; two of them
 * concatenated give ample entropy for a bearer token of this kind.
 * Math.random() would NOT be acceptable here.
 */
function initSecret() {
  const props = PropertiesService.getScriptProperties();
  const existing = props.getProperty('SHARED_SECRET');
  if (existing) {
    Logger.log('A secret already exists. Paste this into the dashboard:\n\n' + existing +
               '\n\nTo rotate it, delete SHARED_SECRET in Project Settings and run this again.');
    return;
  }
  const secret = Utilities.getUuid().replace(/-/g, '') + Utilities.getUuid().replace(/-/g, '');
  props.setProperty('SHARED_SECRET', secret);
  Logger.log('Secret generated and stored. Paste this into the dashboard:\n\n' + secret +
             '\n\nIt will not be shown again, but you can re-run this to read it back.');
}

/**
 * Diagnostic. Writes one row to Checkins using exactly the same code path as a
 * real check-in, but called directly from the editor — no network, no client,
 * no secret.
 *
 *   Passes  -> the server side is fine, so the problem is the request never
 *              arriving. Look at the dashboard's message and the sync chip.
 *   Throws  -> the problem is here, and the error says where.
 *
 * The row is dated 1900-01-01 so it cannot be mistaken for real data, and is
 * ignored by every window the dashboard computes. Delete it when you are done.
 */
function selfTestWrite() {
  const ss = getSS();
  const sheet = ss.getSheetByName('Checkins');
  if (!sheet) throw new Error('No Checkins tab. Run setupSheet first.');

  const before = sheet.getLastRow();
  writeRow('Checkins', {
    date: '1900-01-01', sleep_hours: 7, sleep_quality: 3, energy: 3,
    soreness: 0, stress: 2, illness: false, notes: 'self test', source: 'selftest'
  }, UPSERT_KEYS.Checkins);
  const after = sheet.getLastRow();

  Logger.log('Checkins rows before: ' + before + ', after: ' + after +
    (after > before
      ? '\n\nPASS — the server can write. Delete the 1900-01-01 row, then the ' +
        'problem is between your phone and here.'
      : '\n\nRow count did not change. If a 1900-01-01 row already existed it was ' +
        'updated in place, which is also a pass.'));
}

function setupSheet() {
  const ss = getSS();
  Object.keys(SCHEMA).forEach(function (tab) {
    let sheet = ss.getSheetByName(tab);
    if (!sheet) sheet = ss.insertSheet(tab);
    const headers = SCHEMA[tab];
    sheet.getRange(1, 1, 1, headers.length).setValues([headers]).setFontWeight('bold');
    sheet.setFrozenRows(1);
    headers.forEach(function (h, i) {
      if (DATE_COLUMNS.indexOf(h) !== -1) {
        sheet.getRange(1, i + 1, sheet.getMaxRows()).setNumberFormat('@');
      }
    });
  });
  return 'Created or verified ' + Object.keys(SCHEMA).length + ' tabs';
}

// ---------------------------------------------------------------------------
// Read
// ---------------------------------------------------------------------------
/**
 * Deliberately serves no data.
 *
 * A GET cannot carry the shared secret except in the query string, which ends
 * up in browser history, screen shares and Google's request logs. So reads go
 * through doPost instead, where the secret travels in the body.
 *
 * The practical effect: the /exec URL on its own is useless. Whoever holds it
 * also needs the secret. This endpoint exists only so that opening the URL in
 * a browser returns something harmless instead of the training log.
 */
function doGet(e) {
  return json({
    ok: true,
    service: 'training-dashboard',
    hint: 'Reads require POST {secret, action:"bootstrap"}.'
  });
}

/**
 * Returns null when the tab does not exist, which is NOT the same as an empty
 * tab. Collapsing the two to [] hid a missing-schema bug behind a dashboard
 * that looked merely empty.
 */
function readTab(tab, since) {
  const sheet = getSS().getSheetByName(tab);
  if (!sheet) return null;
  if (sheet.getLastRow() < 2) return [];

  const values = sheet.getDataRange().getDisplayValues();
  const headers = values[0];
  const dateIdx = headers.indexOf('date');

  const rows = [];
  for (let r = 1; r < values.length; r++) {
    if (values[r].join('') === '') continue;
    if (since && dateIdx !== -1 && values[r][dateIdx] && values[r][dateIdx] < since) continue;
    const row = {};
    headers.forEach(function (h, c) { row[h] = values[r][c]; });
    rows.push(row);
  }
  return rows;
}

// ---------------------------------------------------------------------------
// Write
// ---------------------------------------------------------------------------
const ACTION_TO_TAB = {
  health: 'HealthDaily',
  checkin: 'Checkins',
  pain: 'Pain',
  test: 'Tests',
  session: 'Sessions',         // append a new session
  session_update: 'Sessions',  // amend an existing one by session_id
  creatine: 'Creatine'
};

function doPost(e) {
  let body;
  try {
    body = JSON.parse(e.postData.contents);
  } catch (err) {
    return json({ ok: false, error: 'malformed request body' });
  }

  const expected = PropertiesService.getScriptProperties().getProperty('SHARED_SECRET');
  if (!expected) return json({ ok: false, error: 'server has no SHARED_SECRET set — run initSecret' });
  if (body.secret !== expected) return json({ ok: false, error: 'unauthorised' });

  // Reads take no lock: they must not block a check-in trying to write.
  if (body.action === 'bootstrap') {
    try {
      const since = (body.payload && body.payload.since) || '';
      const data = {};
      const missing = [];
      Object.keys(SCHEMA).forEach(function (tab) {
        const rows = readTab(tab, since);
        if (rows === null) { missing.push(tab); data[tab] = []; }
        else data[tab] = rows;
      });
      return json({
        ok: true, serverTime: new Date().toISOString(), data: data,
        missingTabs: missing   // non-empty means setupSheet has not run here
      });
    } catch (err) {
      return json({ ok: false, error: String(err) });
    }
  }

  // Bulk upsert, used by the Apple Health importer. A year of daily summaries
  // sent one request at a time would take several minutes; this merges the
  // whole set in memory and writes the tab back in a single call.
  if (body.action === 'health_bulk') {
    const lock = LockService.getScriptLock();
    try {
      lock.waitLock(30000);
      const incoming = (body.payload && body.payload.rows) || [];
      if (!incoming.length) return json({ ok: false, error: 'no rows supplied' });
      const n = bulkUpsert('HealthDaily', incoming, ['date']);
      return json({ ok: true, written: n, serverTime: new Date().toISOString() });
    } catch (err) {
      return json({ ok: false, error: String(err) });
    } finally {
      try { lock.releaseLock(); } catch (ignored) {}
    }
  }

  const lock = LockService.getScriptLock();
  try {
    lock.waitLock(20000);

    const tab = ACTION_TO_TAB[body.action];
    if (!tab) return json({ ok: false, error: 'unknown action: ' + body.action });

    const payload = body.payload || {};
    if (!payload.date) return json({ ok: false, error: 'payload.date required' });

    // Stamp arrival server-side. The dashboard reports staleness from these,
    // so they must not depend on the client choosing to send them.
    const now = new Date().toISOString();
    if (tab === 'HealthDaily' && !payload.received_at) payload.received_at = now;
    if (tab === 'Checkins' && !payload.submitted_at) payload.submitted_at = now;

    // session_update targets an existing planned row by session_id.
    if (body.action === 'session_update') {
      const updated = updateSessionById(payload);
      return json({ ok: updated, error: updated ? null : 'session_id not found',
                    serverTime: new Date().toISOString() });
    }

    writeRow(tab, payload, UPSERT_KEYS[tab] || null);
    return json({ ok: true, serverTime: new Date().toISOString() });

  } catch (err) {
    return json({ ok: false, error: String(err) });
  } finally {
    try { lock.releaseLock(); } catch (ignored) {}
  }
}

function writeRow(tab, payload, keyColumns) {
  const sheet = getSS().getSheetByName(tab);
  if (!sheet) throw new Error('missing tab: ' + tab);

  const headers = SCHEMA[tab];
  const row = headers.map(function (h) {
    return payload[h] === undefined || payload[h] === null ? '' : payload[h];
  });

  if (keyColumns && sheet.getLastRow() > 1) {
    const existing = sheet.getRange(2, 1, sheet.getLastRow() - 1, headers.length).getDisplayValues();
    const wanted = keyColumns.map(function (k) { return String(payload[k] === undefined ? '' : payload[k]); }).join('\u0000');
    for (let i = 0; i < existing.length; i++) {
      const found = keyColumns.map(function (k) { return existing[i][headers.indexOf(k)]; }).join('\u0000');
      if (found === wanted) {
        sheet.getRange(i + 2, 1, 1, headers.length).setValues([row]);
        return;
      }
    }
  }
  sheet.appendRow(row);
}

/**
 * Merge many rows into a tab in one write.
 *
 * Existing rows win on fields the incoming row leaves blank, so a re-import of
 * a narrower export cannot blank out data already present.
 */
function bulkUpsert(tab, incoming, keyColumns) {
  const sheet = getSS().getSheetByName(tab);
  if (!sheet) throw new Error('missing tab: ' + tab + ' — run setupSheet');

  const headers = SCHEMA[tab];
  const keyOf = function (obj) {
    return keyColumns.map(function (k) { return String(obj[k] === undefined ? '' : obj[k]); }).join('\u0000');
  };

  const existing = sheet.getLastRow() > 1
    ? sheet.getRange(2, 1, sheet.getLastRow() - 1, headers.length).getDisplayValues()
    : [];

  const merged = [];
  const index = {};
  existing.forEach(function (row) {
    if (row.join('') === '') return;
    const obj = {};
    headers.forEach(function (h, i) { obj[h] = row[i]; });
    index[keyOf(obj)] = merged.length;
    merged.push(obj);
  });

  incoming.forEach(function (row) {
    const k = keyOf(row);
    if (index[k] === undefined) {
      index[k] = merged.length;
      merged.push(row);
    } else {
      const target = merged[index[k]];
      headers.forEach(function (h) {
        if (row[h] !== undefined && row[h] !== null && row[h] !== '') target[h] = row[h];
      });
    }
  });

  merged.sort(function (a, b) { return String(a.date) < String(b.date) ? -1 : 1; });

  const out = merged.map(function (o) {
    return headers.map(function (h) { return o[h] === undefined || o[h] === null ? '' : o[h]; });
  });
  if (sheet.getLastRow() > 1) sheet.getRange(2, 1, sheet.getLastRow() - 1, headers.length).clearContent();
  if (out.length) sheet.getRange(2, 1, out.length, headers.length).setValues(out);
  return out.length;
}

function updateSessionById(payload) {
  const sheet = getSS().getSheetByName('Sessions');
  const headers = SCHEMA.Sessions;
  const idIdx = headers.indexOf('session_id');
  if (sheet.getLastRow() < 2) return false;

  const ids = sheet.getRange(2, idIdx + 1, sheet.getLastRow() - 1, 1).getDisplayValues();
  for (let i = 0; i < ids.length; i++) {
    if (ids[i][0] === String(payload.session_id)) {
      headers.forEach(function (h, c) {
        if (payload[h] !== undefined) sheet.getRange(i + 2, c + 1).setValue(payload[h]);
      });
      return true;
    }
  }
  return false;
}

function json(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}
