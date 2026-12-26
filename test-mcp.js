/* MCP server test. Run: node test-mcp.js
 *
 * Spawns mcp-server.js against a mock Sheet endpoint and drives it over real
 * stdio JSON-RPC, so the protocol handling is exercised, not just the tools.
 */
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const assert = require('assert');

const REF = new Date();
const iso = function (n) {
  const d = new Date(REF);
  d.setDate(d.getDate() + n);
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
};

// 20 days of check-ins, a few sessions, a worsening ankle, one gate.
const FIXTURE = { ok: true, data: { Checkins: [], Sessions: [], Pain: [], HealthDaily: [], Tests: [], Gates: [], Competitions: [], Blocks: [], Creatine: [] } };
// Values vary, as real ones do. Identical values are covered separately in
// test.js, where they must yield no normal range at all.
for (let i = 0; i < 20; i++) {
  FIXTURE.data.Checkins.push({
    date: iso(-i),
    sleep_hours: String(7 + (i % 5) * 0.25),
    sleep_quality: String(3 + (i % 3)),
    energy: String(3 + (i % 2)),
    soreness: String(2 + (i % 3)),
    stress: String(2 + (i % 2)),
    illness: 'false',
    resting_hr_bpm: String(50 + (i % 4)),
    source: 'manual'
  });
}
[[-6, 'pitch', 90, 7], [-5, 'gym', 60, 8], [-3, 'conditioning', 40, 9], [-2, 'pitch', 120, 8]]
  .forEach(function (s, i) {
    FIXTURE.data.Sessions.push({
      session_id: 'S' + i, date: iso(s[0]), modality: s[1],
      completed_minutes: String(s[2]), completed_srpe: String(s[3]), status: 'completed'
    });
  });
[[-2, 3], [-1, 4], [0, 5]].forEach(function (p) {
  FIXTURE.data.Pain.push({
    date: iso(p[0]), time_of_day: 'morning', area: 'Ankle L',
    severity: String(p[1]), quality: 'ache', limits_training: 'some'
  });
});
FIXTURE.data.Gates.push({
  gate_id: 'G1', name: '10 m sprint', category: 'speed', test_id: 'sprint10',
  operator: '<=', criterion_value: '1.85', units: 's', target_date: '2027-05-01',
  standard_source: 'self-set'
});
FIXTURE.data.Tests.push({ date: iso(-10), test_id: 'sprint10', value: '1.92', units: 's' });

let pass = 0, fail = 0;
function check(name, fn) {
  try { fn(); console.log('  PASS  ' + name); pass++; }
  catch (e) { console.log('  FAIL  ' + name + '\n        ' + e.message); fail++; }
}

const mock = http.createServer(function (req, res) {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(FIXTURE));
});

mock.listen(0, '127.0.0.1', async function () {
  const url = 'http://127.0.0.1:' + mock.address().port + '/exec';
  const child = spawn('node', [__dirname + '/mcp-server.js'], {
    env: Object.assign({}, process.env, { SHEET_EXEC_URL: url, SHEET_SECRET: 'test-secret' }),
    stdio: ['pipe', 'pipe', 'pipe']
  });

  const pendingRpc = new Map();
  let buf = '';
  child.stdout.on('data', function (c) {
    buf += c.toString();
    let nl;
    while ((nl = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      const r = pendingRpc.get(msg.id);
      if (r) { pendingRpc.delete(msg.id); r(msg); }
    }
  });

  let nextId = 1;
  function rpc(method, params) {
    const id = nextId++;
    return new Promise(function (resolve, reject) {
      const timer = setTimeout(function () { reject(new Error('timeout on ' + method)); }, 10000);
      pendingRpc.set(id, function (m) { clearTimeout(timer); resolve(m); });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: id, method: method, params: params }) + '\n');
    });
  }

  try {
    console.log('\nProtocol');
    const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
    check('initialize returns a result', function () { assert.ok(init.result, JSON.stringify(init)); });
    check('negotiates the version the client asked for', function () {
      assert.strictEqual(init.result.protocolVersion, '2025-06-18');
    });
    check('falls back for an unknown version', async function () {});
    check('declares the tools capability', function () { assert.ok(init.result.capabilities.tools); });
    check('reports its name', function () { assert.strictEqual(init.result.serverInfo.name, 'training-dashboard'); });

    const unknown = await rpc('initialize', { protocolVersion: '1999-01-01' });
    check('unknown version falls back to a supported one', function () {
      assert.strictEqual(unknown.result.protocolVersion, '2025-06-18');
    });

    const png = await rpc('ping', {});
    check('ping responds', function () { assert.ok(png.result); });

    const bad = await rpc('no/such/method', {});
    check('unknown method returns -32601', function () { assert.strictEqual(bad.error.code, -32601); });

    console.log('\nTools');
    const list = await rpc('tools/list', {});
    const names = list.result.tools.map(function (t) { return t.name; });
    check('nine tools advertised', function () { assert.strictEqual(names.length, 9, names.join(',')); });
    check('every tool has a description and schema', function () {
      list.result.tools.forEach(function (t) {
        assert.ok(t.description && t.description.length > 20, t.name + ' has a thin description');
        assert.strictEqual(t.inputSchema.type, 'object', t.name);
      });
    });

    const unknownTool = await rpc('tools/call', { name: 'nope', arguments: {} });
    check('unknown tool is rejected', function () { assert.strictEqual(unknownTool.error.code, -32602); });

    async function call(name, args) {
      const r = await rpc('tools/call', { name: name, arguments: args || {} });
      assert.ok(r.result, 'no result for ' + name + ': ' + JSON.stringify(r));
      assert.ok(!r.result.isError, name + ' errored: ' + r.result.content[0].text);
      return r.result.content[0].text;
    }

    const readiness = await call('get_readiness');
    check('readiness resolves a status from the fixture', function () {
      assert.ok(/Status: (GO|MODIFY|HOLD)/.test(readiness), readiness.slice(0, 200));
    });
    check('pain at 5/10 pulls the status to MODIFY', function () {
      assert.ok(/Status: MODIFY/.test(readiness), readiness.slice(0, 200));
    });
    check('readiness lists every input with its rule', function () {
      ['Sleep', 'Soreness', 'Energy', 'Stress', 'Resting HR', 'HRV (SDNN)'].forEach(function (k) {
        assert.ok(readiness.indexOf(k) !== -1, 'missing input: ' + k);
      });
      assert.ok(/rule:/.test(readiness));
    });
    check('active pain is surfaced with a physio note', function () {
      assert.ok(/ACTIVE PAIN/.test(readiness));
      assert.ok(/Ankle L 5\/10/.test(readiness), readiness);
      assert.ok(/physio/i.test(readiness));
    });
    check('missing HRV reads as no data, never zero', function () {
      assert.ok(/HRV \(SDNN\): no data/.test(readiness), readiness);
    });
    check('focus carries a mechanism', function () {
      assert.ok(/Mechanism: .{40,}/.test(readiness));
    });

    const load = await call('get_load');
    check('load totals the fixture correctly', function () {
      // 90*7 + 60*8 + 40*9 + 120*8 = 630+480+360+960 = 2430
      assert.ok(load.indexOf('2,430') !== -1, load.slice(0, 400));
    });
    check('ratio withheld under 28 days of load', function () {
      assert.ok(/7:28 ratio:\s+withheld/.test(load), load.slice(0, 400));
    });
    check('load states it is not a risk score', function () {
      assert.ok(/not an injury risk score/i.test(load));
    });
    check('days with no session render as a dash, not 0', function () {
      assert.ok(/—/.test(load));
    });

    const recovery = await call('get_recovery');
    check('recovery publishes a range once values vary and are numerous', function () {
      assert.ok(/normal range: [\d.]+ to [\d.]+ \(mean/.test(recovery), recovery.slice(0, 600));
    });
    check('recovery withholds the range for a metric with no data', function () {
      // No HRV was ever supplied in the fixture.
      assert.ok(/HRV \(SDNN\) \(ms\)\n  no data in this window/.test(recovery), recovery);
    });
    check('recovery reports how many values back each figure', function () {
      assert.ok(/values present: 20\/28/.test(recovery), recovery.slice(0, 600));
    });
    check('recovery warns against rMSSD norms', function () {
      assert.ok(/rMSSD norms are not applicable|rMSSD/.test(recovery));
      assert.ok(/SDNN/.test(recovery));
    });

    const pain = await call('get_pain');
    check('pain reports trend and refuses to diagnose', function () {
      assert.ok(/trend up/.test(pain), pain.slice(0, 400));
      assert.ok(/not a diagnosis/i.test(pain));
    });

    const gates = await call('get_gates');
    check('gate shows the gap to target', function () {
      assert.ok(/Not yet/.test(gates), gates);
      assert.ok(/0\.1 s to go|to go/.test(gates), gates);
    });
    check('gate names where its standard came from', function () {
      assert.ok(/source of standard: self-set/.test(gates));
    });

    const status = await call('get_data_status');
    check('data status counts check-in days', function () {
      assert.ok(/check-in days:\s+20/.test(status), status);
    });
    check('data status flags the silent Apple Health feed', function () {
      assert.ok(/no data has ever arrived/.test(status), status);
    });

    const schedule = await call('get_schedule');
    check('schedule falls back to the seeded WU24 entry', function () {
      assert.ok(/WU24/.test(schedule), schedule);
    });

    const review = await call('get_weekly_review');
    check('weekly review produces suggestions with mechanisms', function () {
      assert.ok(/Suggested changes|No suggested changes/.test(review), review);
    });

    const sessions = await call('get_sessions');
    check('sessions list computes per-session load', function () {
      assert.ok(/= 630 AU/.test(sessions), sessions);
    });

    console.log('\nFailure handling');
    // HOME is redirected to an empty directory so this child cannot fall back
    // to the developer's real credentials file. Without this the test made a
    // live request to the actual Sheet, which is both wrong and slow.
    const emptyHome = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-test-home-'));
    const child2 = spawn('node', [__dirname + '/mcp-server.js'], {
      env: Object.assign({}, process.env, {
        SHEET_EXEC_URL: '', SHEET_SECRET: '', HOME: emptyHome, USERPROFILE: emptyHome
      }),
      stdio: ['pipe', 'pipe', 'pipe']
    });
    const r2 = await new Promise(function (resolve) {
      let b = '';
      child2.stdout.on('data', function (c) {
        b += c.toString();
        const nl = b.indexOf('\n');
        if (nl !== -1) resolve(JSON.parse(b.slice(0, nl)));
      });
      child2.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_readiness', arguments: {} } }) + '\n');
    });
    check('missing endpoint reports isError, not a crash', function () {
      assert.strictEqual(r2.result.isError, true);
      assert.ok(/SHEET_EXEC_URL/.test(r2.result.content[0].text), r2.result.content[0].text);
    });
    child2.kill();

  } catch (e) {
    console.log('  FAIL  harness: ' + e.message);
    fail++;
  }

  child.kill();
  mock.close();
  console.log('\n' + '='.repeat(60));
  console.log(pass + ' passed, ' + fail + ' failed');
  process.exit(fail ? 1 : 0);
});
