const express = require('express');
const fileUpload = require('express-fileupload');
const cors = require('cors');
const path = require('path');
const { randomUUID } = require('crypto');
const { execFile } = require('child_process');
const { promisify } = require('util');
const fs = require('fs');

const execFileAsync = promisify(execFile);
const app = express();
const UPLOAD_ROOT = process.env.UPLOAD_DIR
  ? path.resolve(process.env.UPLOAD_DIR)
  : path.join(__dirname, 'uploads');
const PRESET_DIR = path.join(__dirname, '../public/presets');
const TASK_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const MAX_OUTPUT_SIZE = 10 * 1024 * 1024;
const CXX = process.env.CXX || 'g++';
const presetFileMap = {
  'random-int': path.join(PRESET_DIR, 'random-int.cpp'),
  permutation: path.join(PRESET_DIR, 'permutation.cpp'),
  'multi-random-array': path.join(PRESET_DIR, 'multi-random-array.cpp'),
};

app.use(cors());
app.use(fileUpload({ limits: { fileSize: 2 * 1024 * 1024, files: 3 } }));
app.use(express.json({ limit: '16kb' }));

function isTaskId(value) {
  return typeof value === 'string' && TASK_ID_PATTERN.test(value);
}

function getTaskDir(taskId) {
  return path.join(UPLOAD_ROOT, taskId);
}

function parseRounds(value) {
  if (value === undefined) return 10;
  if (typeof value !== 'number' && typeof value !== 'string') return null;
  if (typeof value === 'string' && value.trim() === '') return null;
  const rounds = Number(value);
  return Number.isInteger(rounds) && rounds >= 1 && rounds <= 100 ? rounds : null;
}

async function compile(src, out) {
  try {
    await execFileAsync(CXX, [src, '-O2', '-std=c++17', '-o', out], {
      timeout: 10000,
      maxBuffer: MAX_OUTPUT_SIZE,
      windowsHide: true,
    });
    return '';
  } catch (err) {
    return err.stderr || err.message;
  }
}

function runExe(exe, input, timeout) {
  return new Promise((resolve, reject) => {
    const child = execFile(exe, {
      timeout,
      maxBuffer: MAX_OUTPUT_SIZE,
      windowsHide: true,
    }, (err, stdout, stderr) => {
      if (err) {
        reject(new Error(stderr.trim() || (err.killed ? `运行超时（${timeout}ms）` : err.message)));
      } else {
        resolve(stdout);
      }
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

function trimLines(value) {
  return value.split(/\r?\n/).map(line => line.trimEnd()).join('\n').trim();
}

app.post('/api/upload', async (req, res) => {
  const { brute, prog, gen } = req.files || {};
  const isFile = file => file && typeof file.mv === 'function';
  if (!isFile(brute) || !isFile(prog) || (gen && !isFile(gen))) {
    return res.status(400).json({ error: '请上传 brute.cpp、prog.cpp' });
  }

  const preset = req.body?.preset;
  const presetPath = presetFileMap[preset];
  if (!gen && (!preset || !presetPath || !fs.existsSync(presetPath))) {
    return res.status(400).json({ error: '请上传 gen.cpp 或选择有效的预设' });
  }

  const taskId = randomUUID();
  const taskDir = getTaskDir(taskId);
  try {
    const presetCode = gen ? '' : await fs.promises.readFile(presetPath, 'utf-8');
    await fs.promises.mkdir(taskDir, { recursive: true });
    await Promise.all([
      brute.mv(path.join(taskDir, 'brute.cpp')),
      prog.mv(path.join(taskDir, 'prog.cpp')),
      gen
        ? gen.mv(path.join(taskDir, 'gen.cpp'))
        : fs.promises.writeFile(path.join(taskDir, 'gen.cpp'), presetCode),
    ]);
    return res.status(201).json({ message: '上传成功', taskId });
  } catch (err) {
    await fs.promises.rm(taskDir, { recursive: true, force: true });
    console.error('Upload failed:', err);
    return res.status(500).json({ error: '上传失败，请重试' });
  }
});

app.post('/api/duipai', async (req, res) => {
  const rounds = parseRounds(req.body?.rounds);
  if (rounds === null) {
    return res.status(400).json({ error: '对拍轮数必须为 1 到 100 之间的整数' });
  }

  const taskId = req.body?.taskId;
  if (!isTaskId(taskId)) {
    return res.status(400).json({ error: '任务 ID 无效，请重新上传代码' });
  }

  const taskDir = getTaskDir(taskId);
  const sources = ['brute.cpp', 'prog.cpp', 'gen.cpp'].map(file => path.join(taskDir, file));
  try {
    await Promise.all(sources.map(source => fs.promises.access(source)));
  } catch {
    return res.status(404).json({ error: '任务不存在或文件不完整，请重新上传' });
  }

  try {
    const compilation = await Promise.all([
      compile(sources[0], path.join(taskDir, 'brute.exe'))
        .then(error => error && `brute.cpp 编译失败：\n${error}`),
      compile(sources[1], path.join(taskDir, 'prog.exe'))
        .then(error => error && `prog.cpp 编译失败：\n${error}`),
      compile(sources[2], path.join(taskDir, 'gen.exe'))
        .then(error => error && `gen.cpp 编译失败：\n${error}`),
    ]);
    const compileError = compilation.find(Boolean);
    if (compileError) {
      return res.status(422).json({ status: 'compile_error', error: compileError });
    }

    const executables = ['brute.exe', 'prog.exe', 'gen.exe'].map(file => path.join(taskDir, file));
    const results = [];
    for (let i = 0; i < rounds; i += 1) {
      let input;
      try {
        input = await runExe(executables[2], '', 2000);
      } catch (err) {
        results.push({
          input: '',
          brute: '',
          prog: '',
          ok: false,
          error: `数据生成失败：${err.message}`,
        });
        continue;
      }

      const [bruteResult, progResult] = await Promise.allSettled([
        runExe(executables[0], input, 2000),
        runExe(executables[1], input, 2000),
      ]);
      const bruteError = bruteResult.status === 'rejected' ? bruteResult.reason.message : '';
      const progError = progResult.status === 'rejected' ? progResult.reason.message : '';
      const bruteOutput = bruteResult.status === 'fulfilled' ? bruteResult.value : '';
      const progOutput = progResult.status === 'fulfilled' ? progResult.value : '';
      const ok = !bruteError && !progError && trimLines(bruteOutput) === trimLines(progOutput);
      results.push({
        input: input.trim(),
        brute: bruteError ? `[运行错误]\n${bruteError}` : bruteOutput.trim(),
        prog: progError ? `[运行错误]\n${progError}` : progOutput.trim(),
        ok,
        error: bruteError || progError || '',
      });
    }
    return res.json({ status: 'success', results });
  } catch (err) {
    console.error('Duipai failed:', err);
    return res.status(500).json({ error: '对拍失败，请稍后重试' });
  }
});

app.post('/api/cleanup', async (req, res) => {
  const taskId = req.body?.taskId;
  if (!isTaskId(taskId)) {
    return res.status(400).json({ error: '任务 ID 无效' });
  }
  try {
    await fs.promises.rm(getTaskDir(taskId), { recursive: true, force: true });
    return res.json({ status: 'ok' });
  } catch (err) {
    console.error('Cleanup failed:', err);
    return res.status(500).json({ error: '清理失败，请稍后重试' });
  }
});

app.use('/api', (req, res) => {
  res.status(404).json({ error: '接口不存在' });
});

const isProd = process.env.NODE_ENV === 'production' || process.env.STATIC_SERVE === '1';
if (isProd) {
  const distPath = path.join(__dirname, '../dist');
  if (fs.existsSync(distPath)) {
    app.use(express.static(distPath));
    app.get('*', (req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
    console.log('Serving static front-end from dist/');
  } else {
    console.warn('dist/ directory not found, static front-end not served.');
  }
}

app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  const status = err.code === 'LIMIT_FILE_SIZE' ? 413 : 500;
  const message = status === 413 ? '上传文件不能超过 2MB' : '服务器内部错误';
  console.error(err);
  res.status(status).json({ error: message });
});

if (require.main === module) {
  const port = Number(process.env.PORT) || 3001;
  app.listen(port, () => {
    console.log(`Server running at http://localhost:${port}`);
    if (isProd) {
      console.log('Production mode: static front-end enabled.');
    } else {
      console.log('Development mode: please run "npm run dev" in project root for front-end.');
    }
  });
}

module.exports = app;
