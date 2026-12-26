#!/usr/bin/env node
/**
 * MCP server exposing the training Sheet to Claude.
 *
 * Read-only by design: Claude can look at your training log but cannot write
 * to it. Logging stays a deliberate act in the dashboard.
 *
 * It does not reimplement any of the maths. The calculation layer is loaded
 * out of index.html and executed as-is, so the readiness status Claude sees is
 * byte-for-byte the one on your phone. Two implementations would eventually
 * disagree, and a coaching conversation built on a stale formula is worse than
 * no coaching conversation.
 *
 * Credentials live in ~/.config/athlete-dashboard/credentials.json (mode 600):
 *   { "exec_url": "https://script.google.com/macros/s/.../exec", "secret": "..." }
 * or in SHEET_EXEC_URL / SHEET_SECRET, which take precedence.
 *
 * Keeping them in one file outside any repository means no MCP config needs to
 * hold them. Reads are POSTs carrying the secret in the body, so the /exec URL
 * on its own grants nothing.
 *
 * Register it with:
 *   devin mcp add training -- node /ABSOLUTE/PATH/mcp-server.js
 * or in Claude Desktop's claude_desktop_config.json:
 *   { "mcpServers": { "training": {
 *       "command": "node", "args": ["/ABSOLUTE/PATH/mcp-server.js"] }}}
 *
 * Protocol: JSON-RPC 2.0 over newline-delimited stdio. Nothing but protocol
 * messages may go to stdout; diagnostics go to stderr.
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');

const CACHE_MS = Number(process.env.SHEET_CACHE_MS || 60000);
const SUPPORTED_PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05'];

/**
 * Credentials, in order of preference:
 *   1. SHEET_EXEC_URL / SHEET_SECRET environment variables
 *   2. ~/.config/athlete-dashboard/credentials.json
 *
 * The file exists so the secret never has to be written into an MCP config
 * that lives inside this repository. Claude Desktop's config is outside the
 * repo and is fine, but Devin's local scope is `.devin/` — which is not.
 * One file, outside any repo, mode 600, referenced by both.
 */
const CRED_PATH = path.join(os.homedir(), '.config', 'athlete-dashboard', 'credentials.json');
let credCache = null;

function creds() {
  if (credCache && credCache.url && credCache.secret) return credCache;

  let url = process.env.SHEET_EXEC_URL || '';
  let secret = process.env.SHEET_SECRET || '';

  if (!url || !secret) {
    try {
      const stat = fs.statSync(CRED_PATH);
      if (stat.mode & 0o077) {
        log('WARNING: ' + CRED_PATH + ' is readable by other users. Run: chmod 600 ' + CRED_PATH);
      }
      const j = JSON.parse(fs.readFileSync(CRED_PATH, 'utf8'));
      url = url || j.exec_url || '';
      secret = secret || j.secret || '';
    } catch (e) {
      // Absent or unreadable is not an error here; the caller reports it.
    }
  }

  credCache = { url: url, secret: secret };
  return credCache;
}

// ---------------------------------------------------------------------------
// Load the dashboard's calculation layer
// ---------------------------------------------------------------------------
const EXPORTS = [
  'CONFIG', 'rows', 'buildDaily', 'loadSummary', 'evaluateReadiness', 'activePain',
  'deriveFocus', 'metricSeries', 'baselineOf', 'gateStatus', 'weeklyReview',
  'nextComp', 'allComps', 'precompWindow', 'campSoon', 'isTravelDay', 'latestRow',
  'rangeOfDays', 'addDays', 'diffDays', 'today', 'prettyDate', 'weekdayOf',
  'distinctCheckinDays', 'distinctLoggedDays', 'hrvBaseline', 'rhrBaseline',
  'fmtAU', 'fmt1', 'num', 'mean', 'sd', 'sessionLoad'
];

function loadApp() {
  const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
  const m = html.match(/<script>([\s\S]*?)<\/script>/);
  if (!m) throw new Error('no script block found in index.html');

  const ctx = { console: { log: log, warn: log, error: log } };
  vm.createContext(ctx);
  vm.runInContext(
    m[1] +
    '\nglobalThis.__APP = {' + EXPORTS.join(',') + '};' +
    '\nglobalThis.__setData = function(d){ DATA = Object.assign({}, EMPTY, d); };',
    ctx
  );
  return { app: ctx.__APP, setData: ctx.__setData };
}

const { app: A, setData } = loadApp();

function log() {
  process.stderr.write('[training-mcp] ' + Array.from(arguments).join(' ') + '\n');
}

// ---------------------------------------------------------------------------
// Data
// ---------------------------------------------------------------------------
let cache = { at: 0, data: null };

async function ensureData() {
  const c = creds();
  if (!c.url || !c.secret) {
    throw new Error(
      'No credentials. Set SHEET_EXEC_URL and SHEET_SECRET, or create ' + CRED_PATH +
      ' containing {"exec_url":"https://script.google.com/macros/s/.../exec","secret":"..."} ' +
      '(run initSecret in Apps Script to read the secret back).');
  }
  if (cache.data && Date.now() - cache.at < CACHE_MS) {
    setData(cache.data);
    return cache.data;
  }
  const res = await fetch(c.url, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain;charset=utf-8' },
    body: JSON.stringify({ secret: c.secret, action: 'bootstrap' })
  });
  if (!res.ok) throw new Error('HTTP ' + res.status + ' from the Sheet endpoint');

  const body = await res.text();
  let json;
  try {
    json = JSON.parse(body);
  } catch (e) {
    // A private deployment returns a sign-in page rather than JSON.
    throw new Error(/<html|<!doctype/i.test(body)
      ? 'Got a web page, not data — the deployment is probably private. Set Access to "Anyone" and redeploy.'
      : 'Unparseable response from the Sheet endpoint');
  }
  if (!json.ok) throw new Error(json.error || 'Sheet endpoint reported an error');

  // An absent tab reads as empty, which would otherwise be reported as "no
  // data yet" when in fact nothing can ever be written to it.
  if (Array.isArray(json.missingTabs) && json.missingTabs.length) {
    throw new Error('The Sheet is missing these tabs: ' + json.missingTabs.join(', ') +
      '. Run setupSheet in Apps Script. Until then nothing can be logged to them, ' +
      'and any figures here would be misleading.');
  }

  cache = { at: Date.now(), data: json.data };
  setData(json.data);
  return json.data;
}

const ref = (args) => (args && args.date) || A.today();

// ---------------------------------------------------------------------------
// Formatting helpers. Every one of these must carry the same caveats the
// dashboard shows, or the model will read confidence that is not there.
// ---------------------------------------------------------------------------
function val(v, units) {
  return v === null || v === undefined || v === '' ? 'no data' : v + (units ? ' ' + units : '');
}

function baselineNote(n) {
  const need = A.CONFIG.thresholds.minDaysForStatus;
  return n < need
    ? 'BUILDING BASELINE — ' + n + '/' + need + ' days of check-ins. Readiness status is ' +
      'withheld until there is enough history. Do not infer a status from the raw inputs below.'
    : null;
}

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------
const TOOLS = {

  get_readiness: {
    description: 'Readiness for a given day (GO / MODIFY / HOLD / BUILDING BASELINE), ' +
      'with every input, its threshold and the formula behind it. Also returns active ' +
      'pain, the 48-hour pre-competition rule and travel/camp flags.',
    schema: { type: 'object', properties: { date: { type: 'string', description: 'YYYY-MM-DD, defaults to today' } } },
    run: function (args) {
      const d = ref(args);
      const rd = A.evaluateReadiness(d);
      const focus = A.deriveFocus(rd, d);
      const pw = A.precompWindow(d);
      const camp = A.campSoon(d);

      const out = [];
      out.push('Date: ' + A.prettyDate(d) + ' (' + d + ')');
      out.push('Status: ' + rd.status);
      if (rd.reason) out.push('Note: ' + rd.reason);
      out.push('');
      out.push('Inputs (worst one decides the status):');
      rd.rules.forEach(function (r) {
        out.push('  ' + r.name + ': ' + r.value +
          '  [' + (r.level === 'na' ? 'no data' : r.level) + ']  rule: ' + r.formula);
      });

      out.push('');
      if (rd.pain.length) {
        out.push('ACTIVE PAIN (shown regardless of status):');
        rd.pain.forEach(function (p) {
          out.push('  ' + p.area + ' ' + p.severity + '/10, day ' + p.days + ', trend ' + p.trend +
            (p.limits && p.limits !== 'none' ? ', limits training: ' + p.limits : '') +
            (p.physio ? ' — persisting or worsening, physio referral suggested' : ''));
        });
      } else {
        out.push('Active pain: none reported.');
      }

      if (pw) {
        out.push('');
        out.push('HARD RULE: ' + pw.comp.name + ' starts in ' + pw.daysOut + ' day(s). High-load ' +
          'sessions inside ' + A.CONFIG.thresholds.precompHours + ' hours must be removed. ' +
          'This applies regardless of how good readiness looks.');
      }
      if (camp) {
        out.push('');
        out.push('CAMP: ' + camp.comp.name + ' in ' + camp.daysOut + ' day(s). This is a heavy ' +
          'training weekend, NOT something to taper for. It counts fully toward load.');
      }
      if (A.isTravelDay(d)) out.push('TRAVEL DAY: high-load sessions should be removed.');

      out.push('');
      out.push('Focus: ' + focus.text);
      out.push('Mechanism: ' + focus.why);
      return out.join('\n');
    }
  },

  get_load: {
    description: 'Training load over a window. Session load is sRPE (CR-10) x minutes in ' +
      'arbitrary units (AU), per Foster et al. 2001. Returns daily and weekly totals, the ' +
      'modality split, and the 7:28 ratio as descriptive context only.',
    schema: {
      type: 'object',
      properties: {
        date: { type: 'string', description: 'end date YYYY-MM-DD, defaults to today' },
        days: { type: 'number', description: 'window length, default 28' }
      }
    },
    run: function (args) {
      const d = ref(args);
      const n = (args && args.days) || 28;
      const daily = A.buildDaily();
      const sm = A.loadSummary(daily, d);

      const out = [];
      out.push('Load to ' + A.prettyDate(d) + ', units AU (sRPE x minutes)');
      out.push('  7-day total:          ' + A.fmtAU(sm.acute));
      out.push('  28-day total:         ' + A.fmtAU(sm.chronic));
      out.push('  28-day weekly mean:   ' + A.fmtAU(sm.chronicWeekly));
      out.push('  7:28 ratio:           ' + (sm.acwr === null ? 'withheld — ' + sm.acwrBlockedReason : A.fmt1(sm.acwr)));
      out.push('  Monotony:             ' + (sm.monotony === null ? 'withheld — load too uniform to compute' : A.fmt1(sm.monotony)));
      out.push('  Strain:               ' + (sm.strain === null ? 'n/a' : A.fmtAU(sm.strain)));
      out.push('  Days with logged load: ' + sm.daysOfData);
      out.push('');
      out.push('The 7:28 ratio is descriptive context, not an injury risk score. The injury');
      out.push('literature on this ratio is methodologically contested. Do not present it as risk.');
      out.push('');

      const byMod = {};
      const days = A.rangeOfDays(d, n);
      days.forEach(function (dd) {
        if (!daily[dd]) return;
        Object.keys(daily[dd].byModality).forEach(function (k) {
          byMod[k] = (byMod[k] || 0) + daily[dd].byModality[k];
        });
      });
      out.push('Modality split over ' + n + ' days:');
      if (!Object.keys(byMod).length) out.push('  no sessions logged');
      Object.keys(byMod).forEach(function (k) {
        out.push('  ' + k + ': ' + A.fmtAU(byMod[k]) + ' AU');
      });

      out.push('');
      out.push('Daily (blank = nothing logged, which is distinct from a zero-load rest day):');
      days.forEach(function (dd) {
        const rec = daily[dd];
        if (!rec) { out.push('  ' + dd + ' ' + A.weekdayOf(dd) + '  —'); return; }
        out.push('  ' + dd + ' ' + A.weekdayOf(dd) + '  ' + A.fmtAU(rec.completed) + ' AU' +
          (rec.planned > rec.completed ? '  (planned ' + A.fmtAU(rec.planned) + ')' : ''));
      });
      return out.join('\n');
    }
  },

  get_sessions: {
    description: 'Individual training sessions in a date range, with modality, minutes, sRPE and computed load.',
    schema: {
      type: 'object',
      properties: {
        from: { type: 'string', description: 'YYYY-MM-DD' },
        to: { type: 'string', description: 'YYYY-MM-DD' }
      }
    },
    run: function (args) {
      const to = (args && args.to) || A.today();
      const from = (args && args.from) || A.addDays(to, -27);
      const list = A.rows('Sessions')
        .filter(function (r) { return r.date >= from && r.date <= to; })
        .sort(function (a, b) { return a.date < b.date ? -1 : 1; });

      if (!list.length) return 'No sessions logged between ' + from + ' and ' + to + '.';
      const out = ['Sessions ' + from + ' to ' + to + ':'];
      list.forEach(function (s) {
        const load = A.sessionLoad(s.completed_srpe, s.completed_minutes);
        out.push('  ' + s.date + ' ' + A.weekdayOf(s.date) + '  ' + (s.modality || '?') +
          '  ' + (s.label || '') +
          '  ' + val(s.completed_minutes, 'min') + ' @ sRPE ' + val(s.completed_srpe) +
          '  = ' + (load === null ? 'no load (incomplete record)' : load + ' AU') +
          '  [' + (s.status || '?') + ']');
      });
      return out.join('\n');
    }
  },

  get_recovery: {
    description: 'Recovery metrics with each one\'s personal normal range. HRV is Apple Health ' +
      'SDNN in ms — it is NOT rMSSD and rMSSD reference ranges do not apply. Ranges are ' +
      'withheld until there are enough values.',
    schema: {
      type: 'object',
      properties: {
        date: { type: 'string' },
        days: { type: 'number', description: 'window length, default 28' }
      }
    },
    run: function (args) {
      const d = ref(args);
      const n = (args && args.days) || 28;
      const days = A.rangeOfDays(d, n);
      const out = ['Recovery over ' + n + ' days to ' + A.prettyDate(d) + ':', ''];

      A.CONFIG.recoveryMetrics.forEach(function (m) {
        const series = A.metricSeries(m, days);
        const present = series.filter(function (p) { return p.value !== null; });
        const bl = A.baselineOf(series.map(function (p) { return p.value; }));
        const last7 = series.slice(-7).filter(function (p) { return p.value !== null; })
          .map(function (p) { return p.value; });

        out.push(m.label + ' (' + m.units + ')');
        if (!present.length) { out.push('  no data in this window'); out.push(''); return; }
        out.push('  7-day mean: ' + (last7.length ? A.fmt1(A.mean(last7)) : 'no data in last 7 days') +
          '   values present: ' + present.length + '/' + n);
        out.push('  normal range: ' + (bl.ready
          ? A.fmt1(bl.lo) + ' to ' + A.fmt1(bl.hi) + ' (mean ' + A.fmt1(bl.mean) + ' +/- 1 SD, n=' + bl.n + ')'
          : 'withheld — ' + bl.reason));
        out.push('  recent: ' + present.slice(-10).map(function (p) {
          return p.date.slice(5) + '=' + A.fmt1(p.value) + (p.src === 'apple_health' ? '*' : '');
        }).join(' ') + '   (* = from Apple Health, else entered by hand)');
        out.push('');
      });
      out.push('HRV is SDNN as reported by Apple Health. Baselines are this athlete\'s own');
      out.push('distribution; population rMSSD norms are not applicable and must not be used.');
      return out.join('\n');
    }
  },

  get_pain: {
    description: 'Pain by body area over a window, with severity, day count, trend and whether ' +
      'a physio referral is indicated. Morning and evening entries collapse to the worst of the day.',
    schema: { type: 'object', properties: { date: { type: 'string' }, days: { type: 'number' } } },
    run: function (args) {
      const d = ref(args);
      const n = (args && args.days) || 28;
      const days = A.rangeOfDays(d, n);
      const active = A.activePain(d);

      const out = ['Pain to ' + A.prettyDate(d) + ':', ''];
      if (!active.length) out.push('No active pain (nothing reported in the last 7 days).');
      active.forEach(function (p) {
        out.push('  ' + p.area + ': ' + p.severity + '/10, day ' + p.days + ', trend ' + p.trend +
          (p.quality ? ', ' + p.quality : '') +
          (p.limits && p.limits !== 'none' ? ', limits training: ' + p.limits : '') +
          (p.physio ? '\n    -> persisting or worsening: suggest a physio. Do not attempt a diagnosis.' : ''));
      });

      const hist = A.rows('Pain').filter(function (r) { return days.indexOf(r.date) !== -1; })
        .sort(function (a, b) { return a.date < b.date ? -1 : 1; });
      if (hist.length) {
        out.push('');
        out.push('Raw entries in window (date, slot, area, severity):');
        hist.forEach(function (r) {
          out.push('  ' + r.date + ' ' + (r.time_of_day || 'unspecified') + ' ' + r.area + ' ' + r.severity + '/10');
        });
      }
      out.push('');
      out.push('This is a log, not a diagnosis. Worsening or persistent pain warrants a physio.');
      return out.join('\n');
    }
  },

  get_gates: {
    description: 'Performance gates: criterion, latest test result, personal best and pass / not yet. ' +
      'An untested gate is reported as untested, never as a failure.',
    schema: { type: 'object', properties: {} },
    run: function () {
      const gates = A.rows('Gates').filter(function (g) { return g.gate_id; });
      if (!gates.length) {
        return 'No gates defined. Nothing has been assumed: there are no published GB U24 ' +
          'physical standards, so criteria must come from the athlete or a coach.';
      }
      const out = ['Gates:', ''];
      gates.forEach(function (g) {
        const st = A.gateStatus(g);
        out.push('  ' + (g.name || g.gate_id) + ' [' + (g.category || '?') + ']');
        out.push('    criterion: ' + (g.operator || '?') + ' ' + val(g.criterion_value) + ' ' + (g.units || ''));
        out.push('    latest:    ' + (st.value === undefined || st.value === null ? 'not tested' :
          A.fmt1(st.value) + ' ' + (g.units || '') + ' on ' + st.latest.date));
        if (st.best !== undefined) out.push('    best:      ' + A.fmt1(st.best) + ' ' + (g.units || ''));
        out.push('    status:    ' + st.label +
          (st.gap !== undefined && st.state === 'notyet' ? ' (' + A.fmt1(Math.abs(st.gap)) + ' ' + (g.units || '') + ' to go)' : ''));
        out.push('    source of standard: ' + (g.standard_source || 'unstated'));
        out.push('');
      });
      return out.join('\n');
    }
  },

  get_schedule: {
    description: 'Upcoming competitions, camps and selection events with days remaining, priority ' +
      'and whether the date is confirmed or provisional. Camps do not trigger a taper.',
    schema: { type: 'object', properties: { date: { type: 'string' } } },
    run: function (args) {
      const d = ref(args);
      const comps = A.allComps().filter(function (c) { return (c.end_date || c.start_date) >= d; });
      if (!comps.length) return 'No upcoming events in the Competitions tab.';

      const out = ['Upcoming, from ' + A.prettyDate(d) + ':', ''];
      comps.forEach(function (c) {
        const n = A.diffDays(d, c.start_date);
        out.push('  ' + (n <= 0 ? 'NOW' : 'in ' + n + ' days') + '  ' + c.name);
        out.push('    ' + c.start_date + (c.end_date && c.end_date !== c.start_date ? ' to ' + c.end_date : '') +
          '  priority ' + (c.priority || '?') + '  type ' + (c.type || '?') +
          '  date ' + (c.date_status || 'unknown') +
          (c.location ? '  ' + c.location : ''));
        if (String(c.type).toLowerCase() === 'camp') {
          out.push('    Camp: counts fully toward load, no taper beforehand.');
        }
        if (c.travel_start) out.push('    travel ' + c.travel_start + ' to ' + (c.travel_end || c.travel_start));
      });
      out.push('');
      out.push('Events marked provisional are draft dates and may move.');
      return out.join('\n');
    }
  },

  get_weekly_review: {
    description: 'Week in review: sessions completed, load change against the previous week, ' +
      'recovery deltas with sample sizes, pain trend, and at most three suggested changes, ' +
      'each with the mechanism behind it.',
    schema: { type: 'object', properties: { date: { type: 'string' } } },
    run: function (args) {
      const d = ref(args);
      const rv = A.weeklyReview(d);
      if (!rv.enoughData) {
        return 'Not enough logged for a weekly review (needs 7 check-ins or 3 logged sessions). ' +
          'Do not substitute an impression for the data that is missing.';
      }
      const out = ['Week to ' + A.prettyDate(d) + ':', ''];
      out.push('  sessions completed: ' + rv.sessions +
        (rv.plannedCount ? ' of ' + rv.plannedCount + ' planned' : ''));
      out.push('  load this week:     ' + A.fmtAU(rv.loadThis) + ' AU');
      out.push('  load previous week: ' + A.fmtAU(rv.loadPrev) + ' AU');
      out.push('  change:             ' + (rv.loadPct === null ? 'n/a (no previous week)' :
        (rv.loadPct >= 0 ? '+' : '') + Math.round(rv.loadPct) + '%'));
      out.push('');
      out.push('Recovery (means of available values; sample size matters):');
      rv.recovery.forEach(function (r) {
        out.push('  ' + r.metric.label + ': ' +
          (r.now === null ? 'no data' : A.fmt1(r.now) + ' ' + r.metric.units + ' (n=' + r.n + ')') +
          ' vs ' + (r.prev === null ? 'no data' : A.fmt1(r.prev) + ' (n=' + r.nPrev + ')'));
      });
      out.push('');
      out.push('Pain: ' + (rv.pain.length
        ? rv.pain.map(function (p) { return p.area + ' ' + p.severity + '/10 day ' + p.days + ' ' + p.trend; }).join('; ')
        : 'none active'));
      out.push('');
      if (!rv.suggestions.length) {
        out.push('No suggested changes: nothing is outside its threshold.');
      } else {
        out.push('Suggested changes (max 3, ranked):');
        rv.suggestions.forEach(function (s, i) {
          out.push('  ' + (i + 1) + '. ' + s.title);
          out.push('     ' + s.detail);
          out.push('     why: ' + s.why);
        });
      }
      return out.join('\n');
    }
  },

  get_data_status: {
    description: 'How much data exists and when each source last updated. Call this first if you ' +
      'are about to draw a conclusion — several metrics are deliberately withheld until there ' +
      'is enough history, and absence of data is not the same as a zero.',
    schema: { type: 'object', properties: {} },
    run: function () {
      const d = A.today();
      const t = A.CONFIG.thresholds;
      const ci = A.distinctCheckinDays();
      const ld = A.distinctLoggedDays();

      const out = ['Data status as of ' + A.prettyDate(d) + ':', ''];
      const note = baselineNote(ci);
      if (note) { out.push(note); out.push(''); }

      out.push('  check-in days:       ' + ci + '  (readiness status needs ' + t.minDaysForStatus + ')');
      out.push('  days with load:      ' + ld + '  (7:28 ratio needs ' + t.minDaysForACWR + ')');
      out.push('  HRV baseline needs:  ' + t.minDaysForHRV + ' nights; currently ' + A.hrvBaseline(d).n);
      out.push('');
      out.push('Row counts and most recent entry per source:');
      ['Checkins', 'Sessions', 'Pain', 'HealthDaily', 'Tests', 'Gates', 'Competitions', 'Blocks', 'Creatine']
        .forEach(function (tab) {
          const r = A.latestRow(tab, d);
          out.push('  ' + tab.padEnd(14) + A.rows(tab).length + ' rows' +
            (r && r.date ? ', latest ' + r.date : ', no dated rows'));
        });

      const hd = A.latestRow('HealthDaily', d);
      out.push('');
      out.push('Apple Health feed: ' + (hd
        ? 'last row ' + hd.date + (hd.received_at ? ', received ' + hd.received_at : '') +
          (A.diffDays(hd.date, d) > 1 ? '  — STALE, the Shortcut may have stopped running' : '')
        : 'no data has ever arrived'));
      return out.join('\n');
    }
  }
};

// ---------------------------------------------------------------------------
// JSON-RPC over stdio
// ---------------------------------------------------------------------------
function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\n');
}
function result(id, res) { send({ jsonrpc: '2.0', id: id, result: res }); }
function failure(id, code, message) { send({ jsonrpc: '2.0', id: id, error: { code: code, message: message } }); }

async function handle(msg) {
  const { id, method, params } = msg;

  // Notifications carry no id and get no response.
  if (id === undefined || id === null) return;

  switch (method) {
    case 'initialize': {
      const asked = params && params.protocolVersion;
      return result(id, {
        protocolVersion: SUPPORTED_PROTOCOLS.indexOf(asked) !== -1 ? asked : SUPPORTED_PROTOCOLS[0],
        capabilities: { tools: {} },
        serverInfo: { name: 'training-dashboard', version: '1.0.0' }
      });
    }

    case 'ping':
      return result(id, {});

    case 'tools/list':
      return result(id, {
        tools: Object.keys(TOOLS).map(function (name) {
          return { name: name, description: TOOLS[name].description, inputSchema: TOOLS[name].schema };
        })
      });

    case 'tools/call': {
      const name = params && params.name;
      const tool = TOOLS[name];
      if (!tool) return failure(id, -32602, 'Unknown tool: ' + name);
      try {
        await ensureData();
        const text = tool.run(params.arguments || {});
        return result(id, { content: [{ type: 'text', text: text }] });
      } catch (err) {
        // Tool failures are results, not protocol errors, so the model can see
        // and relay what went wrong.
        return result(id, {
          content: [{ type: 'text', text: 'Could not read the training data: ' + err.message }],
          isError: true
        });
      }
    }

    case 'resources/list':
      return result(id, { resources: [] });
    case 'prompts/list':
      return result(id, { prompts: [] });

    default:
      return failure(id, -32601, 'Method not found: ' + method);
  }
}

let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', function (chunk) {
  buffer += chunk;
  let nl;
  while ((nl = buffer.indexOf('\n')) !== -1) {
    const line = buffer.slice(0, nl).trim();
    buffer = buffer.slice(nl + 1);
    if (!line) continue;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch (e) {
      log('dropped unparseable line');
      continue;
    }
    Promise.resolve(handle(msg)).catch(function (err) {
      log('handler error: ' + err.message);
      if (msg && msg.id !== undefined && msg.id !== null) failure(msg.id, -32603, err.message);
    });
  }
});

process.stdin.on('end', function () { process.exit(0); });

const _c = creds();
log('ready' + (_c.url && _c.secret
  ? ''
  : ' — WARNING: no credentials found, every tool call will fail. See ' + CRED_PATH));
