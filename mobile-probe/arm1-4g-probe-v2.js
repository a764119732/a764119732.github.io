// Shadowrocket: read-only cellular proxy test, local results, no telemetry.
(function () {
  'use strict';
  const endpoint = 'https://www.cloudflare.com/cdn-cgi/trace';
  const policies = [
    ['TLS baseline (current node)', 'PROXY'],
    ['REALITY Chrome', 'ARM1 Test REALITY chrome'],
    ['REALITY Safari', 'ARM1 Test REALITY safari'],
    ['REALITY iOS', 'ARM1 Test REALITY ios'],
    ['AnyTLS', 'ARM1 Test AnyTLS'],
    ['Hysteria2', 'ARM1 Test Hysteria2'],
    ['Cloudflare WS', 'ARM1 Test Cloudflare WS'],
    ['VMess TCP', 'ARM1 Test VMess TCP'],
    ['Shadowsocks TCP', 'ARM1 Test Shadowsocks TCP']
  ];
  const key = 'arm1.4g.probe.v2';
  const MAX_ROUNDS = 24;
  const TIMEOUT = 8;
  const NEW_SESSION_GAP = 12 * 60 * 60 * 1000;
  const started = Date.now();

  function notify(title, message) {
    console.log(title + '\n' + message);
    if (typeof $notification !== 'undefined') $notification.post(title, '', message);
  }

  function save(state) {
    if (!$persistentStore.write(JSON.stringify(state), key)) throw Error('local_storage_failed');
  }

  function probe(policy) {
    const begin = Date.now();
    return new Promise(resolve => {
      const options = {
        url: endpoint + '?arm1-probe=' + begin + '-' + Math.random().toString(36).slice(2),
        timeout: TIMEOUT, 'auto-redirect': false, 'auto-cookie': false,
        headers: {'X-Surge-Proxy': policy, 'Cache-Control': 'no-cache', 'Connection': 'close'}
      };
      try {
        $httpClient.get(options, (error, response, body) => {
          const ms = Math.max(0, Date.now() - begin);
          const status = response && Number(response.status || response.statusCode);
          if (error || status !== 200 || typeof body !== 'string') {
            resolve({trace: false, error: error ? 'request_error' : 'http_error', ms});
            return;
          }
          const fields = {};
          for (const line of body.split('\n')) {
            const at = line.indexOf('=');
            if (at > 0) fields[line.slice(0, at)] = line.slice(at + 1).trim();
          }
          resolve({trace: Boolean(fields.ip && fields.loc), ip: fields.ip, loc: fields.loc,
                   error: 'invalid_trace', ms});
        });
      } catch (_) {
        resolve({trace: false, error: 'client_error', ms: Date.now() - begin});
      }
    });
  }

  function findTarget(results) {
    // The phone learns the target locally. Prefer its original selected US proxy,
    // corroborated by a named test node. If the baseline is down, require two named
    // US nodes to agree. A single uncorroborated address cannot establish the target.
    const named = results.slice(1).filter(r => r.trace && r.loc === 'US');
    const baseline = results[0];
    if (baseline.trace && baseline.loc === 'US' && named.some(r => r.ip === baseline.ip)) {
      return baseline.ip;
    }
    const counts = {};
    named.forEach(r => { counts[r.ip] = (counts[r.ip] || 0) + 1; });
    const candidates = Object.keys(counts).sort((a,b) => counts[b]-counts[a]);
    if (candidates.length && counts[candidates[0]] >= 2 &&
        (candidates.length === 1 || counts[candidates[0]] > counts[candidates[1]])) return candidates[0];
    return null;
  }

  function describe(rounds) {
    if (!rounds.length) return '尚无有效样本，暂不排名。';
    return policies.map(([label], i) => {
      const samples = rounds.map(r => r.results[i]);
      const times = samples.filter(s => s.ok).map(s => s.ms).sort((a,b) => a-b);
      let streak = 0, longest = 0;
      for (const sample of samples) {
        streak = sample.ok ? 0 : streak + 1;
        longest = Math.max(longest, streak);
      }
      const mid = times.length ? times[Math.ceil(times.length / 2) - 1] : null;
      const p90 = times.length >= 10 ? times[Math.ceil(times.length * .9) - 1] : null;
      return {label, total: samples.length, passed: times.length, mid, p90, longest};
    }).sort((a,b) => b.passed-a.passed || a.longest-b.longest || (a.mid??Infinity)-(b.mid??Infinity))
      .map(x => `${x.label} ${x.passed}/${x.total} 中位${x.mid===null?'--':x.mid+'ms'} P90 ${x.p90===null?'--':x.p90+'ms'} 连败${x.longest}`).join('\n');
  }

  async function run() {
    let state;
    try { state = JSON.parse($persistentStore.read(key) || 'null'); } catch (_) { state = null; }
    if (!state || (state.lastSeen && started - state.lastSeen >= NEW_SESSION_GAP)) {
      state = {rounds: [], skipped: 0, attempts: 0, lease: 0, target: null};
    }
    if (state.lease && started - state.lease < 120000) return;
    state.lastSeen = started;
    if (state.attempts >= MAX_ROUNDS || state.blocked) { save(state); return; }
    // Explicit Wi-Fi detection is best effort; keep Wi-Fi off during a test session.
    if (typeof $network !== 'undefined' && $network && $network.wifi && $network.wifi.ssid) {
      save(state);
      console.log('检测到 Wi-Fi，跳过本轮，不消耗测试次数。');
      return;
    }
    state.lease = started;
    state.attempts++;
    save(state);

    const controls = await Promise.all([probe('REJECT'), probe('ARM1_NONEXISTENT_CONTROL'), probe('DIRECT')]);
    if (controls[0].trace || controls[1].trace) {
      state.skipped++;
      state.blocked = true;
      state.lease = 0;
      save(state);
      notify('ARM1 测试停止', '策略指定功能未通过负对照，无法区分各节点。');
      return;
    }
    const raw = new Array(policies.length);
    const indexes = policies.map((_,i) => (i + state.attempts - 1) % policies.length);
    for (let i=0; i<indexes.length; i+=3) {
      await Promise.all(indexes.slice(i,i+3).map(async index => {
        raw[index] = await probe(policies[index][1]);
      }));
    }
    const target = state.target || findTarget(raw);
    const direct = controls[2];
    if (target && direct.trace && direct.ip === target) {
      state.skipped++;
      state.blocked = true;
      state.lease = 0;
      save(state);
      notify('ARM1 测试停止', '直连与代理出口相同，无法确认策略控制是否实际生效。');
      return;
    }
    const newlyCalibrated = Boolean(target && !state.target);
    if (target) state.target = target;
    const results = raw.map(r => {
      const ok = Boolean(target && r.trace && r.loc === 'US' && r.ip === target);
      return {ok, trace: r.trace, error: ok ? null : r.trace ? 'wrong_egress' : r.error, ms: r.ms};
    });
    if (!target || (!direct.trace && !results.some(r => r.ok))) {
      state.skipped++;
      console.log('本轮目标未确认或所有连接均失败，记录为未判定。');
    } else {
      state.rounds.push({time: new Date(started).toISOString(), results});
    }
    state.lease = 0;
    save(state);
    const report = `尝试 ${state.attempts}/${MAX_ROUNDS}，有效 ${state.rounds.length}，未判定 ${state.skipped}\n`+
        `本机识别的共同美国出口：${state.target || '待确认'}\n`+describe(state.rounds);
    if (newlyCalibrated || [1,6,12,24].includes(state.attempts)) notify('ARM1 蜂窝对照结果', report);
    else console.log(report);
  }

  run().catch(() => notify('ARM1 测试停止', '脚本环境或本地存储不可用，请检查脚本日志。'))
    .then(() => $done());
})();
