'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const services = require('../src/services');

const NETSTAT_SAMPLE = [
  '  TCP    127.0.0.1:8080         0.0.0.0:0              LISTENING       12776',
  '  TCP    127.0.0.1:8888         0.0.0.0:0              LISTENING       7232',
  '  TCP    127.0.0.1:54321        127.0.0.1:8080         TIME_WAIT       0',
].join('\n');

const STRATA_READY = { status: 'ok', loaded: true };
const HINDSIGHT_READY = { status: 'healthy' };

function refused() { const e = new Error('refused'); e.code = 'ECONNREFUSED'; return e; }
function timedOut() { const e = new Error('timeout'); e.code = 'ETIMEDOUT'; return e; }

// 按 URL 端口路由到 strata/hindsight 的假 fetch;opts[which] 是 () => 数据 或 () => Error
function fakeFetch(opts) {
  return async (url) => {
    const which = url.includes(':8080') ? 'strata' : 'hindsight';
    const r = opts[which]();
    if (r instanceof Error) throw r;
    return { ok: true, status: 200, json: async () => r };
  };
}

test('parsePidFromNetstat 取 LISTENING 行末列 PID', () => {
  assert.strictEqual(services.parsePidFromNetstat(NETSTAT_SAMPLE, 8080), 12776);
  assert.strictEqual(services.parsePidFromNetstat(NETSTAT_SAMPLE, 8888), 7232);
  assert.strictEqual(services.parsePidFromNetstat(NETSTAT_SAMPLE, 9999), null);
});

test('probeHealth: 2xx+JSON → up;ECONNREFUSED → down;超时 → unknown', async () => {
  assert.deepStrictEqual(
    await services.probeHealth('http://x/health', { fetchImpl: async () => ({ ok: true, status: 200, json: async () => STRATA_READY }) }),
    { state: 'up', data: STRATA_READY });
  assert.deepStrictEqual(
    await services.probeHealth('http://x/health', { fetchImpl: async () => { throw refused(); } }),
    { state: 'down' });
  assert.deepStrictEqual(
    await services.probeHealth('http://x/health', { fetchImpl: async () => { throw timedOut(); } }),
    { state: 'unknown' });
  assert.deepStrictEqual(
    await services.probeHealth('http://x/health', { fetchImpl: async () => ({ ok: false, status: 500, json: async () => ({}) }) }),
    { state: 'unknown' });
});

test('manager: 两服务 up → gateReady true, gateReason ""', async () => {
  const m = services.createManager({
    fetchImpl: fakeFetch({ strata: () => STRATA_READY, hindsight: () => HINDSIGHT_READY }),
  });
  await m.refresh();
  const s = m.snapshot();
  assert.strictEqual(s.strata.state, 'up');
  assert.strictEqual(s.hindsight.state, 'up');
  assert.strictEqual(s.gateReady, true);
  assert.strictEqual(s.gateReason, '');
});

test('manager refresh: 稳态不重发 onEvent(M1)', async () => {
  let emits = 0;
  const opts = { strata: () => STRATA_READY, hindsight: () => HINDSIGHT_READY };
  const m = services.createManager({ fetchImpl: fakeFetch(opts), onEvent: () => { emits++; } });
  await m.refresh(); await m.refresh(); await m.refresh();
  assert.strictEqual(emits, 1); // 首必发(渲染层要初始状态),此后稳态零发
});

test('manager refresh: 状态变必发、health 抖动不发(M1)', async () => {
  let emits = 0;
  const opts = { strata: () => STRATA_READY, hindsight: () => HINDSIGHT_READY };
  const m = services.createManager({ fetchImpl: fakeFetch(opts), onEvent: () => { emits++; } });
  await m.refresh();
  opts.strata = () => ({ ...STRATA_READY, tick: 99 });      // health 变、state 仍 up:不发
  await m.refresh();
  opts.strata = () => ({ status: 'ok', loaded: false });    // up→starting:必发
  await m.refresh();
  assert.strictEqual(emits, 2);
});

test('manager: strata down 时 sequence 先起 strata 再起 hindsight', async () => {
  const spawned = [];
  const spawnedSet = new Set();
  const m = services.createManager({
    fetchImpl: fakeFetch({
      strata: () => (spawnedSet.has('strata') ? STRATA_READY : refused()),
      hindsight: () => (spawnedSet.has('hindsight') ? HINDSIGHT_READY : refused()),
    }),
    spawn: (file, args) => {
      const which = String(args).toLowerCase().includes('hindsight') ? 'hindsight' : 'strata';
      spawned.push(which); spawnedSet.add(which);
      return { pid: 1, unref() {} };
    },
    sleep: async () => {},
  });
  const s = await m.sequence();
  assert.deepStrictEqual(spawned, ['strata', 'hindsight']);
  assert.strictEqual(s.gateReady, true);
});

test('manager: sequence 不重复启动已在跑的服务(收养)', async () => {
  const spawned = [];
  const m = services.createManager({
    fetchImpl: fakeFetch({ strata: () => STRATA_READY, hindsight: () => HINDSIGHT_READY }),
    spawn: (file, args) => { spawned.push(String(args)); return { pid: 1, unref() {} }; },
    sleep: async () => {},
  });
  await m.sequence();
  assert.deepStrictEqual(spawned, []);
});

test('manager: /health 200 但 loaded:false → starting,门禁不解除', async () => {
  const m = services.createManager({
    fetchImpl: fakeFetch({ strata: () => ({ status: 'ok', loaded: false }), hindsight: () => HINDSIGHT_READY }),
  });
  await m.refresh();
  const s = m.snapshot();
  assert.strictEqual(s.strata.state, 'starting');
  assert.strictEqual(s.gateReady, false);
});

test('manager: probe unknown 不阻塞门禁(fail-open)', async () => {
  const m = services.createManager({
    fetchImpl: fakeFetch({ strata: () => timedOut(), hindsight: () => timedOut() }),
  });
  await m.refresh();
  assert.strictEqual(m.snapshot().gateReady, true);
});

test('manager: stop(strata) 级联 stop(hindsight)', async () => {
  const killed = [];
  const m = services.createManager({
    netstat: async () => NETSTAT_SAMPLE,
    killTree: async (pid) => { killed.push(pid); },
    fetchImpl: fakeFetch({ strata: () => STRATA_READY, hindsight: () => HINDSIGHT_READY }),
  });
  await m.stop('strata');
  assert.deepStrictEqual(killed, [12776, 7232]);
});

test('manager: 启动期间再点启动不重复 spawn(in-flight 去重)', async () => {
  let spawnCount = 0;
  let sleeps = 0;
  const m = services.createManager({
    fetchImpl: fakeFetch({ strata: () => refused(), hindsight: () => HINDSIGHT_READY }),
    spawn: () => { spawnCount++; return { pid: 1, unref() {} }; },
    sleep: async () => { await new Promise(r => setTimeout(r, 5)); if (++sleeps >= 3) throw new Error('stop-loop'); },
  });
  const p1 = m.start('strata').catch(() => {});
  await new Promise(r => setTimeout(r, 20)); // 让 p1 进入轮询循环
  const p2 = m.start('strata').catch(() => {});
  await Promise.all([p1, p2]);
  assert.strictEqual(spawnCount, 1);
});

test('manager: 启动期间 down 探针保持 starting 状态(不误显已停止)', async () => {
  let sleeps = 0;
  const m = services.createManager({
    fetchImpl: fakeFetch({ strata: () => refused(), hindsight: () => HINDSIGHT_READY }),
    spawn: () => ({ pid: 1, unref() {} }),
    sleep: async () => { if (++sleeps >= 3) throw new Error('stop-loop'); },
  });
  await m.start('strata').catch(() => {});
  assert.strictEqual(m.snapshot().strata.state, 'starting');
});

test('关闭流程判定: strata 非 down 才弹窗;strata 已停才清理 Hindsight 孤儿', () => {
  assert.strictEqual(services.strataActive({ strata: { state: 'starting' } }), true);
  assert.strictEqual(services.strataActive({ strata: { state: 'unknown' } }), true);
  assert.strictEqual(services.strataActive({ strata: { state: 'down' } }), false);
  assert.strictEqual(services.hindsightOrphan({ strata: { state: 'down' }, hindsight: { state: 'up' } }), true);
  assert.strictEqual(services.hindsightOrphan({ strata: { state: 'down' }, hindsight: { state: 'starting' } }), true);
  assert.strictEqual(services.hindsightOrphan({ strata: { state: 'up' }, hindsight: { state: 'up' } }), false);
});

test('probePort: connect 成功 → up;refused → down;timeout → unknown', async () => {
  assert.deepStrictEqual(await services.probePort(7897, { connect: async () => 'ok' }), { state: 'up' });
  assert.deepStrictEqual(await services.probePort(7897, { connect: async () => 'refused' }), { state: 'down' });
  assert.deepStrictEqual(await services.probePort(7897, { connect: async () => 'timeout' }), { state: 'unknown' });
});

test('manager: clash 状态进 snapshot 但不参与门禁', async () => {
  const m = services.createManager({
    fetchImpl: fakeFetch({ strata: () => STRATA_READY, hindsight: () => HINDSIGHT_READY }),
    probePortImpl: async () => ({ state: 'down' }),
  });
  await m.refresh();
  const s = m.snapshot();
  assert.strictEqual(s.clash.state, 'down');
  assert.strictEqual(s.gateReady, true); // clash 不是会话依赖,门禁不挡
});

test('manager: stop(clash) 按镜像名杀,不走端口 PID', async () => {
  const images = [];
  let netstatCalled = false;
  const m = services.createManager({
    killImages: async list => { images.push(list); },
    netstat: async () => { netstatCalled = true; return NETSTAT_SAMPLE; },
    fetchImpl: fakeFetch({ strata: () => STRATA_READY, hindsight: () => HINDSIGHT_READY }),
    probePortImpl: async () => ({ state: 'up' }),
  });
  await m.stop('clash');
  assert.deepStrictEqual(images, [['clash-verge.exe', 'verge-mihomo.exe']]);
  assert.strictEqual(netstatCalled, false);
});

test('proxyEnvFor: active 时注入代理变量,否则空对象', () => {
  const on = services.proxyEnvFor(true);
  assert.strictEqual(on.HTTP_PROXY, 'http://127.0.0.1:7897');
  assert.strictEqual(on.HTTPS_PROXY, 'http://127.0.0.1:7897');
  assert.strictEqual(on.ALL_PROXY, 'http://127.0.0.1:7897');
  assert.ok(on.NO_PROXY.includes('127.0.0.1'));
  assert.deepStrictEqual(services.proxyEnvFor(false), {});
});

test('parseEnvBat: 解析 set K=V,去成对引号,忽略注释/空行', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'envbat-'));
  const f = path.join(dir, 'env.bat');
  fs.writeFileSync(f, [
    '@echo off',
    'rem 注释行',
    'set FOO=bar',
    'set QUOTED="a b"',
    'set URL=pg0?data_dir=E:/x/y',
    '',
    '  set SPACED = trimmed  ',
  ].join('\r\n'));
  const env = services.parseEnvBat(f);
  assert.strictEqual(env.FOO, 'bar');
  assert.strictEqual(env.QUOTED, 'a b');
  assert.strictEqual(env.URL, 'pg0?data_dir=E:/x/y');
  assert.deepStrictEqual(services.parseEnvBat(path.join(dir, 'nope.bat')), {});
});

test('launchArgs(hindsight): pythonw + 模块入口 + cwd + env.bat 变量 + 日志 fd stdio', () => {
  const r = services.launchArgs('hindsight');
  assert.ok(r.file.endsWith('pythonw.exe'), 'file=' + r.file);
  assert.strictEqual(path.dirname(r.file), path.join(services.HINDSIGHT_DIR, '.venv', 'Scripts'));
  assert.strictEqual(r.args[0], '-c');
  assert.ok(r.args[1].includes('hindsight_api.main'));
  assert.strictEqual(r.opts.cwd, services.HINDSIGHT_DIR);
  assert.strictEqual(r.opts.env.HINDSIGHT_API_PORT, '8888');
  assert.strictEqual(r.opts.env.NO_PROXY, 'localhost,127.0.0.1');
  assert.ok(Array.isArray(r.opts.stdio) && r.opts.stdio[0] === 'ignore');
  assert.strictEqual(r.opts.stdio[1], r.opts.stdio[2]); // stdout/stderr 同一日志句柄
  // 拿得到日志 fd 就是 number;被别的进程占着(EBUSY)则回退 'ignore',服务照常起
  assert.ok(typeof r.opts.stdio[1] === 'number' || r.opts.stdio[1] === 'ignore');
});

test('launchArgs(strata/clash): 对象形态 {file,args,opts}', () => {
  const s = services.launchArgs('strata');
  assert.ok(s.file.endsWith('python.exe'));
  assert.ok(s.args.includes(services.STRATA_CFG));
  const c = services.launchArgs('clash');
  assert.ok(c.file.endsWith('clash-verge.exe'));
});

test('isStrataBusy: generating/排队 → true;idle/缺数据 → false', () => {
  assert.strictEqual(services.isStrataBusy({ live: { state: 'generating', queued: 0 } }), true);
  assert.strictEqual(services.isStrataBusy({ live: { state: 'idle', queued: 2 } }), true);
  assert.strictEqual(services.isStrataBusy({ live: { state: 'idle', queued: 0 } }), false);
  assert.strictEqual(services.isStrataBusy({}), false);
  assert.strictEqual(services.isStrataBusy(null), false);
});

test('termActive: 窗口内有输出 → true;久无输出/从无输出 → false', () => {
  const now = 1000000;
  assert.strictEqual(services.termActive(now - 5000, now, 30000), true);
  assert.strictEqual(services.termActive(now - 31000, now, 30000), false);
  assert.strictEqual(services.termActive(0, now, 30000), false);
});

test('readTail 返回文件末尾若干行', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'svc-tail-'));
  const f = path.join(dir, 'x.log');
  fs.writeFileSync(f, Array.from({ length: 50 }, (_, i) => 'line' + i).join('\n'));
  assert.strictEqual(services.readTail(f, 200000, 30), Array.from({ length: 30 }, (_, i) => 'line' + (20 + i)).join('\n'));
  assert.strictEqual(services.readTail(path.join(dir, 'nope.log')), '');
});
test('parseUpdateCheck: 纯 JSON → 对象;前有杂讯行 → 取 JSON 段;垃圾/空 → null', () => {
  assert.deepStrictEqual(services.parseUpdateCheck('{"a":1}'), { a: 1 });
  assert.deepStrictEqual(services.parseUpdateCheck('Reading feed...\n{"a":1}\n'), { a: 1 });
  assert.strictEqual(services.parseUpdateCheck('not json'), null);
  assert.strictEqual(services.parseUpdateCheck(''), null);
});
test('updateAvailable: control available 或 shape engine 非 current → true;否则 false', () => {
  assert.strictEqual(services.updateAvailable(null), false);
  assert.strictEqual(services.updateAvailable({ control: { status: 'current' }, shape_engines: [] }), false);
  assert.strictEqual(services.updateAvailable({ control: { status: 'available' } }), true);
  assert.strictEqual(services.updateAvailable({ control: { status: 'current' }, shape_engines: [{ status: 'available' }] }), true);
});
test('runStrataUpdate: exit 0 → {code:0,output};exit 非0 → code;spawn error → {code:null,error}', async () => {
  const fake = (exitCode, chunks, fail) => (file, args, opts) => {
    const { EventEmitter } = require('node:events');
    const child = new EventEmitter();
    child.stdout = new EventEmitter(); child.stderr = new EventEmitter();
    child.kill = () => { child.killed = true; };
    setTimeout(() => {
      if (fail) child.emit('error', new Error('ENOENT'));
      else {
        for (const c of chunks) { child.stdout.emit('data', Buffer.from(c)); child.stderr.emit('data', Buffer.from(c)); }
        child.emit('exit', exitCode); child.emit('close', exitCode);
      }
    }, 5);
    child.spawnArgs = args; child.spawnFile = file;
    return child;
  };
  let r = await services.runStrataUpdate(['update', '--check'], { spawnImpl: fake(0, ['{"ok":true}']), timeoutMs: 1000 });
  assert.strictEqual(r.code, 0); assert.match(r.output, /"ok":true/); assert.strictEqual(r.error, '');
  r = await services.runStrataUpdate(['update'], { spawnImpl: fake(7, ['exit7']), timeoutMs: 1000 });
  assert.strictEqual(r.code, 7);
  r = await services.runStrataUpdate(['update'], { spawnImpl: fake(0, [], true), timeoutMs: 1000 });
  assert.strictEqual(r.code, null); assert.match(r.error, /ENOENT/);
});
test('runStrataUpdate: 超时 → kill 并返回 error:"timeout"', async () => {
  const { EventEmitter } = require('node:events');
  await new Promise(resolve => {
    services.runStrataUpdate(['update'], {
      timeoutMs: 30,
      spawnImpl: () => {
        const child = new EventEmitter();
        child.stdout = new EventEmitter(); child.stderr = new EventEmitter();
        child.kill = () => { child.killed = true; child.emit('exit', null); resolve(); };
        setTimeout(() => child.kill(), 50);
        return child;
      },
    });
  });
});
test('runStrataUpdate: onOutput 收到增量块;输出累积截断到 20000 字符', async () => {
  const got = [];
  const big = 'x'.repeat(15000);
  await services.runStrataUpdate(['update'], {
    timeoutMs: 1000,
    onOutput: c => got.push(c),
    spawnImpl: () => {
      const { EventEmitter } = require('node:events');
      const child = new EventEmitter();
      child.stdout = new EventEmitter(); child.stderr = new EventEmitter();
      setTimeout(() => { child.stdout.emit('data', Buffer.from(big)); child.stdout.emit('data', Buffer.from(big)); child.emit('exit', 0); child.emit('close', 0); }, 5);
      return child;
    },
  }).then(r => { assert.ok(got.length >= 1); assert.ok(r.output.length <= 20000); });
});

// 审查修复 #1:exit 可能先于 stdio 排空触发(node 文档),尾块会丢——必须等 close
test('runStrataUpdate: exit 之后到达的尾块不能丢(等 close 再收口)', async () => {
  const { EventEmitter } = require('node:events');
  const r = await services.runStrataUpdate(['update', '--check'], {
    timeoutMs: 1000,
    spawnImpl: () => {
      const child = new EventEmitter();
      child.stdout = new EventEmitter(); child.stderr = new EventEmitter();
      setTimeout(() => {
        child.stdout.emit('data', Buffer.from('{"a":'));
        child.emit('exit', 0);                        // exit 先于 stdio 排空
        child.stdout.emit('data', Buffer.from('1}')); // 尾块
        child.emit('close', 0);
      }, 5);
      return child;
    },
  });
  assert.strictEqual(r.code, 0);
  assert.strictEqual(r.output, '{"a":1}');
});
// 审查修复 #2:超时只杀 cmd.exe 会留下孤儿 strata 进程——必须按进程树杀
test('runStrataUpdate: 超时按进程树杀(taskkill /T /F 语义),不是只 child.kill', async () => {
  const { EventEmitter } = require('node:events');
  const killed = [];
  const r = await services.runStrataUpdate(['update'], {
    timeoutMs: 30,
    killTreeImpl: pid => killed.push(pid),
    spawnImpl: () => {
      const child = new EventEmitter();
      child.stdout = new EventEmitter(); child.stderr = new EventEmitter();
      child.pid = 4321;
      child.kill = () => { child.killedDirect = true; };
      return child;
    },
  });
  assert.strictEqual(r.error, 'timeout');
  assert.deepStrictEqual(killed, [4321]);
});

test('scanModelConfigs: 跳过坏 JSON 与非 strata 文件,name/ctx 解析;显示名优先 display_name', () => {
  const dir = path.join(__dirname, 'fixtures', 'model-configs');
  const cfgs = services.scanModelConfigs(dir);
  assert.deepStrictEqual(cfgs.map(c => c.id), ['custom', 'good', 'noargs']);
  assert.strictEqual(cfgs[0].name, 'Qwen4 Uncensored v6 Q4_K_M'); // 自定义模型:display_name 优先于长文件名干
  assert.strictEqual(cfgs[0].ctx, '128k');
  assert.strictEqual(cfgs[1].name, 'qwen4-35b-a3b-ud-q4_k_xl'); // 无 display_name 时回退 model_name
  assert.strictEqual(cfgs[1].ctx, '256k');
  assert.strictEqual(cfgs[2].ctx, '');
  assert.ok(cfgs[0].path.endsWith('strata-custom.json'));
  assert.ok(cfgs[1].path.endsWith('strata-good.json'));
});
test('orderedModels: order 存在的在前按序,新发现追加在尾', () => {
  const cfgs = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
  assert.deepStrictEqual(services.orderedModels(cfgs, ['c', 'gone', 'a']).map(x => x.id), ['c', 'a', 'b']);
  assert.deepStrictEqual(services.orderedModels(cfgs, []).map(x => x.id), ['a', 'b', 'c']);
});
test('resolveActiveModel: 选中有效/选中失效/全空回退', () => {
  const cfgs = [{ id: 'a', path: 'pa' }, { id: 'b', path: 'pb' }];
  assert.deepStrictEqual(services.resolveActiveModel(cfgs, ['a', 'b'], 'b', 'fb'), { id: 'b', path: 'pb' });
  assert.deepStrictEqual(services.resolveActiveModel(cfgs, ['b', 'a'], 'gone', 'fb'), { id: 'b', path: 'pb' });
  assert.deepStrictEqual(services.resolveActiveModel(cfgs, [], '', 'fb'), { id: 'a', path: 'pa' });
  assert.deepStrictEqual(services.resolveActiveModel([], [], '', 'fb'), { id: null, path: 'fb' });
});
test('launchArgs(strata, configPath): 第二参数覆盖 --config', () => {
  const r = services.launchArgs('strata', 'C:\\x\\custom.json');
  assert.ok(r.args.includes('C:\\x\\custom.json'));
  assert.ok(!r.args.includes(services.STRATA_CFG));
});
test('isHindsightSpawn: args 数组含 hindsight 入口才判真(审查 C1:String(args).join 会抛)', () => {
  assert.strictEqual(services.isHindsightSpawn(['-c', 'from hindsight_api.main import main; main()']), true);
  assert.strictEqual(services.isHindsightSpawn(['/root/python.exe', '/root/serve/server.py', '--engine', 'strata']), false);
  assert.strictEqual(services.isHindsightSpawn([]), false);
});
test('manager: start("hindsight") 只 spawn hindsight 不碰 strata', async () => {
  const spawned = [];
  let n = 0;
  const m = services.createManager({
    fetchImpl: fakeFetch({ strata: () => STRATA_READY, hindsight: () => refused() }),
    spawn: (file, args) => { spawned.push(String(args).toLowerCase().includes('hindsight') ? 'hindsight' : 'strata'); return { pid: 1, unref() {} }; },
    // sleep 瞬时注入 + 真实 5 分钟 deadline 会空转;第 4 次抛错掐断 ensureUp 轮询
    sleep: async () => { if (++n > 3) throw new Error('loop-cut'); },
  });
  await assert.rejects(() => m.start('hindsight'), /loop-cut/);
  assert.deepStrictEqual(spawned, ['hindsight']);
});
test('manager: inflight 启动中 refresh 探到 down 时 snapshot 报 starting(审查 I1:止红黄震荡)', async () => {
  let gate;
  const m = services.createManager({
    fetchImpl: fakeFetch({ strata: () => STRATA_READY, hindsight: () => refused() }),
    spawn: () => ({ pid: 1, unref() {} }),
    sleep: () => new Promise(r => { gate = r; }), // 卡住 ensureUp 轮询,制造 inflight 窗口
  });
  const p = m.start('hindsight'); p.catch(() => {});
  await new Promise(r => setTimeout(r, 20)); // 让首探针+spawn+进入 sleep 发生
  await m.refresh();                          // 独立探针把 hindsight 写成 down
  assert.strictEqual(m.snapshot().hindsight.state, 'starting');
  gate();
});
