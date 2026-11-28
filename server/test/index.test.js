const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { spawnSync } = require('node:child_process');

const uploadRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'duipai-toolkit-test-'));
process.env.UPLOAD_DIR = uploadRoot;
const app = require('../index');

const solution = '#include <iostream>\nint main(){int n;if(std::cin>>n)std::cout<<n*2<<"\\n";}\n';
const generator = value => `#include <iostream>\nint main(){std::cout<<${value};}\n`;
const hasCompiler = spawnSync(process.env.CXX || 'g++', ['--version'], { stdio: 'ignore' }).status === 0;

let server;
let baseUrl;

test.before(async () => {
  await new Promise(resolve => {
    server = app.listen(0, '127.0.0.1', resolve);
  });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

test.afterEach(() => {
  for (const entry of fs.readdirSync(uploadRoot)) {
    fs.rmSync(path.join(uploadRoot, entry), { recursive: true, force: true });
  }
});

test.after(async () => {
  await new Promise((resolve, reject) => {
    server.close(err => err ? reject(err) : resolve());
  });
  fs.rmSync(uploadRoot, { recursive: true, force: true });
});

async function upload({ brute = solution, prog = solution, gen = generator(1), preset } = {}) {
  const form = new FormData();
  form.append('brute', new Blob([brute], { type: 'text/plain' }), 'brute.cpp');
  form.append('prog', new Blob([prog], { type: 'text/plain' }), 'prog.cpp');
  if (gen !== null) form.append('gen', new Blob([gen], { type: 'text/plain' }), 'gen.cpp');
  if (preset) form.append('preset', preset);
  const response = await fetch(`${baseUrl}/api/upload`, { method: 'POST', body: form });
  return { response, data: await response.json() };
}

async function duipai(taskId, rounds = 1) {
  const response = await fetch(`${baseUrl}/api/duipai`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ taskId, rounds }),
  });
  return { response, data: await response.json() };
}

test('上传缺少必需文件时返回 400，且不创建任务目录', async () => {
  const form = new FormData();
  form.append('brute', new Blob([solution]), 'brute.cpp');
  const response = await fetch(`${baseUrl}/api/upload`, { method: 'POST', body: form });
  assert.equal(response.status, 400);
  assert.match((await response.json()).error, /brute\.cpp、prog\.cpp/);
  assert.deepEqual(fs.readdirSync(uploadRoot), []);
});

test('无效预设返回 400，有效预设可生成独立任务', async () => {
  const invalid = await upload({ gen: null, preset: 'missing' });
  assert.equal(invalid.response.status, 400);
  assert.deepEqual(fs.readdirSync(uploadRoot), []);

  const valid = await upload({ gen: null, preset: 'random-int' });
  assert.equal(valid.response.status, 201);
  assert.match(valid.data.taskId, /^[0-9a-f-]{36}$/);
  const taskDir = path.join(uploadRoot, valid.data.taskId);
  assert.ok(fs.existsSync(path.join(taskDir, 'brute.cpp')));
  assert.ok(fs.existsSync(path.join(taskDir, 'prog.cpp')));
  assert.ok(fs.existsSync(path.join(taskDir, 'gen.cpp')));
});

test('非法轮数全部返回 400，不再产生零轮假成功', async () => {
  for (const rounds of ['', 'abc', 1.5, 0, 101, null, true]) {
    const { response, data } = await duipai(randomUUID(), rounds);
    assert.equal(response.status, 400, `rounds=${String(rounds)}`);
    assert.match(data.error, /1 到 100/);
  }
});

test('拒绝缺失或路径穿越形式的任务 ID', async () => {
  for (const taskId of [undefined, '../outside', 'not-a-task']) {
    const response = await fetch(`${baseUrl}/api/duipai`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ taskId, rounds: 1 }),
    });
    assert.equal(response.status, 400);
  }
});

test('清理接口只删除指定任务', async () => {
  const first = await upload();
  const second = await upload();
  const response = await fetch(`${baseUrl}/api/cleanup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ taskId: first.data.taskId }),
  });
  assert.equal(response.status, 200);
  assert.equal(fs.existsSync(path.join(uploadRoot, first.data.taskId)), false);
  assert.equal(fs.existsSync(path.join(uploadRoot, second.data.taskId)), true);
});

test('编译错误返回 422 和可读诊断', { skip: !hasCompiler }, async () => {
  const { data } = await upload({ brute: 'int main( {' });
  const result = await duipai(data.taskId);
  assert.equal(result.response.status, 422);
  assert.equal(result.data.status, 'compile_error');
  assert.match(result.data.error, /brute\.cpp 编译失败/);
});

test('交错上传与并发对拍不会串任务或串结果', { skip: !hasCompiler }, async () => {
  const [first, second] = await Promise.all([
    upload({ gen: generator(1) }),
    upload({ gen: generator(2) }),
  ]);
  assert.equal(first.response.status, 201);
  assert.equal(second.response.status, 201);
  assert.notEqual(first.data.taskId, second.data.taskId);

  const [firstResult, secondResult] = await Promise.all([
    duipai(first.data.taskId),
    duipai(second.data.taskId),
  ]);
  assert.equal(firstResult.response.status, 200, JSON.stringify(firstResult.data));
  assert.equal(secondResult.response.status, 200, JSON.stringify(secondResult.data));
  assert.equal(firstResult.data.results[0].brute, '2');
  assert.equal(firstResult.data.results[0].prog, '2');
  assert.equal(firstResult.data.results[0].ok, true);
  assert.equal(secondResult.data.results[0].brute, '4');
  assert.equal(secondResult.data.results[0].prog, '4');
  assert.equal(secondResult.data.results[0].ok, true);
});
