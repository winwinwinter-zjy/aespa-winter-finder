// 本地开发服务器：静态文件、特征保存，以及挑战题库管理接口。
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.resolve(__dirname, '..');
const PORT = 8000;
const HOST = '127.0.0.1';
const CHALLENGE_DIR = path.join(ROOT, 'data', 'challenge');
const QUESTIONS_FILE = path.join(CHALLENGE_DIR, 'questions.json');
const LIBRARY_DIR = path.join(ROOT, 'data', 'library');
const LIBRARY_INDEX = path.join(LIBRARY_DIR, 'index.json');
// 题库图片统一放在素材库的团体照/测试集下
const LIB_CHALLENGE_DIR = path.join(LIBRARY_DIR, 'group', 'test');
const LIB_CATS = new Set(['group', 'person']);
const LIB_SPLITS = new Set(['train', 'test']);
const MAX_IMAGE_SIZE = 8 * 1024 * 1024;
const IMAGE_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.webp']);

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml'
};

function sendJson(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}
function inside(base, target) {
  const rel = path.relative(base, target);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}
function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let tooLarge = false;
    req.on('data', chunk => {
      size += chunk.length;
      if (size > limit) tooLarge = true;
      else chunks.push(chunk);
    });
    req.on('end', () => {
      if (tooLarge) reject(Object.assign(new Error('请求内容超过大小限制'), { status: 413 }));
      else resolve(Buffer.concat(chunks));
    });
    req.on('error', reject);
  });
}
function readQuestions() {
  if (!fs.existsSync(QUESTIONS_FILE)) return [];
  return JSON.parse(fs.readFileSync(QUESTIONS_FILE, 'utf8').replace(/^\uFEFF/, ''));
}
function validImageName(name) {
  return typeof name === 'string' && name === path.basename(name) &&
    /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(name) && IMAGE_EXTENSIONS.has(path.extname(name).toLowerCase());
}
function validateQuestions(value) {
  if (!Array.isArray(value) || value.length > 200) throw Object.assign(new Error('题目格式不正确'), { status: 400 });
  const ids = new Set();
  const sources = new Set();
  for (const q of value) {
    if (!q || typeof q.id !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/.test(q.id) || ids.has(q.id)) {
      throw Object.assign(new Error('题目 ID 为空、重复或含非法字符'), { status: 400 });
    }
    if (typeof q.src !== 'string' || sources.has(q.src) || !/^\.\/data\/library\/(group|person)\/(train|test)\/[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(q.src)) {
      throw Object.assign(new Error('题目图片路径重复或不正确'), { status: 400 });
    }
    const target = path.resolve(ROOT, q.src.replace(/^\.\//, ''));
    if (!inside(LIBRARY_DIR, target) || !fs.existsSync(target)) {
      throw Object.assign(new Error('题目图片不存在或路径不安全：' + q.src), { status: 400 });
    }
    if (q.answerIndex !== null && (!Number.isInteger(q.answerIndex) || q.answerIndex < 0 || q.answerIndex > 63)) {
      throw Object.assign(new Error('答案序号不正确'), { status: 400 });
    }
    if (!['easy', 'normal', 'hard'].includes(q.difficulty)) {
      throw Object.assign(new Error('难度必须是 easy、normal 或 hard'), { status: 400 });
    }
    if (typeof q.hint !== 'string' || q.hint.length > 200) {
      throw Object.assign(new Error('提示必须是 200 字以内的文本'), { status: 400 });
    }
    ids.add(q.id);
    sources.add(q.src);
  }
}
function writeQuestions(questions) {
  validateQuestions(questions);
  fs.mkdirSync(CHALLENGE_DIR, { recursive: true });
  const temp = QUESTIONS_FILE + '.' + crypto.randomBytes(4).toString('hex') + '.tmp';
  try {
    fs.writeFileSync(temp, JSON.stringify(questions, null, 2) + '\n');
    fs.renameSync(temp, QUESTIONS_FILE);
  } catch (e) {
    if (fs.existsSync(temp)) fs.unlinkSync(temp);
    throw e;
  }
}
function detectImage(buffer) {
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return '.jpg';
  if (buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return '.png';
  if (buffer.length >= 12 && buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP') return '.webp';
  return null;
}

// ---------- 素材库 ----------
function readLibrary() {
  if (!fs.existsSync(LIBRARY_INDEX)) return { version: 1, items: [] };
  const data = JSON.parse(fs.readFileSync(LIBRARY_INDEX, 'utf8').replace(/^\uFEFF/, ''));
  if (!Array.isArray(data.items)) data.items = [];
  return data;
}
function writeLibrary(data) {
  fs.mkdirSync(LIBRARY_DIR, { recursive: true });
  const temp = LIBRARY_INDEX + '.' + crypto.randomBytes(4).toString('hex') + '.tmp';
  try {
    fs.writeFileSync(temp, JSON.stringify(data, null, 1) + '\n');
    fs.renameSync(temp, LIBRARY_INDEX);
  } catch (e) {
    if (fs.existsSync(temp)) fs.unlinkSync(temp);
    throw e;
  }
}
// rel 形如 data/library/group/test/x.png，只允许落在两级分类目录里
function libraryTarget(rel) {
  if (typeof rel !== 'string') return null;
  const abs = path.resolve(ROOT, rel);
  if (!inside(LIBRARY_DIR, abs)) return null;
  const parts = path.relative(LIBRARY_DIR, abs).split(path.sep);
  if (parts.length !== 3) return null;
  if (!LIB_CATS.has(parts[0]) || !LIB_SPLITS.has(parts[1]) || !validImageName(parts[2])) return null;
  return abs;
}
function uniqueName(dir, name) {
  const ext = path.extname(name);
  const base = name.slice(0, name.length - ext.length);
  let candidate = name;
  let i = 2;
  while (fs.existsSync(path.join(dir, candidate))) candidate = base + '_' + (i++) + ext;
  return candidate;
}
function makeLibraryItem(rel, cat, split, extra) {
  const abs = path.join(ROOT, rel);
  return Object.assign({
    path: rel,
    cat,
    split,
    trained: split === 'train',
    from: 'upload',
    bytes: fs.existsSync(abs) ? fs.statSync(abs).size : 0,
    why: '本地手动上传',
    override: false
  }, extra || {});
}
// 图片换路径后，题库里引用旧路径的题目一并更新
function syncQuestionSource(oldRel, newRel) {
  if (!fs.existsSync(QUESTIONS_FILE)) return;
  const questions = readQuestions();
  let changed = false;
  for (const q of questions) {
    if (q.src === './' + oldRel) { q.src = './' + newRel; changed = true; }
    if (q.sourcePath === oldRel) { q.sourcePath = newRel; changed = true; }
  }
  if (!changed) return;
  for (const q of questions) {
    if (!fs.existsSync(path.resolve(ROOT, q.src.replace(/^\.\//, '')))) {
      throw Object.assign(new Error('题库引用的图片不存在，已放弃本次操作：' + q.src), { status: 409 });
    }
  }
  writeQuestions(questions);
}
function dropQuestionSource(rel) {
  if (!fs.existsSync(QUESTIONS_FILE)) return;
  const questions = readQuestions();
  const hit = questions.find(q => q.src === './' + rel);
  if (hit) throw Object.assign(new Error('题库题目「' + hit.id + '」仍在引用这张图片，不能删除'), { status: 409 });
}

async function handleLibrary(req, res, url) {
  if (req.method === 'GET' && url.pathname === '/__library/state') {
    sendJson(res, 200, { items: readLibrary().items });
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/__library/upload') {
    const cat = url.searchParams.get('cat') || 'group';
    const split = url.searchParams.get('split') || 'test';
    if (!LIB_CATS.has(cat) || !LIB_SPLITS.has(split)) {
      sendJson(res, 400, { error: '分类只能是 group/person 与 train/test' });
      return true;
    }
    const buffer = await readBody(req, MAX_IMAGE_SIZE);
    const extension = detectImage(buffer);
    if (!extension) { sendJson(res, 415, { error: '仅支持有效的 JPG、PNG、WebP 图片' }); return true; }
    const dir = path.join(LIBRARY_DIR, cat, split);
    fs.mkdirSync(dir, { recursive: true });
    const name = 'upload-' + Date.now().toString(36) + '-' + crypto.randomBytes(3).toString('hex') + extension;
    fs.writeFileSync(path.join(dir, name), buffer, { flag: 'wx' });
    const rel = 'data/library/' + cat + '/' + split + '/' + name;
    const data = readLibrary();
    const item = makeLibraryItem(rel, cat, split);
    data.items.push(item);
    writeLibrary(data);
    sendJson(res, 200, { ok: true, item });
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/__library/move') {
    const body = await readBody(req, 64 * 1024);
    let payload;
    try { payload = JSON.parse(body.toString('utf8')); }
    catch { sendJson(res, 400, { error: '请求内容不是合法 JSON' }); return true; }
    const source = libraryTarget(payload.path);
    if (!source) { sendJson(res, 400, { error: '素材库路径不安全' }); return true; }
    if (!LIB_CATS.has(payload.cat) || !LIB_SPLITS.has(payload.split)) {
      sendJson(res, 400, { error: '分类只能是 group/person 与 train/test' });
      return true;
    }
    if (!fs.existsSync(source)) { sendJson(res, 404, { error: '图片不存在' }); return true; }
    const dir = path.join(LIBRARY_DIR, payload.cat, payload.split);
    fs.mkdirSync(dir, { recursive: true });
    const name = uniqueName(dir, path.basename(source));
    const target = path.join(dir, name);
    fs.renameSync(source, target);
    const rel = 'data/library/' + payload.cat + '/' + payload.split + '/' + name;
    try {
      syncQuestionSource(payload.path, rel);
    } catch (e) {
      fs.renameSync(target, source);
      throw e;
    }
    const data = readLibrary();
    const item = data.items.find(it => it.path === payload.path);
    if (item) {
      item.path = rel;
      item.cat = payload.cat;
      item.split = payload.split;
      item.trained = payload.split === 'train';
      item.override = true;
    } else {
      data.items.push(makeLibraryItem(rel, payload.cat, payload.split, { from: payload.path, why: '手动归类' }));
    }
    writeLibrary(data);
    sendJson(res, 200, { ok: true, item: item || data.items[data.items.length - 1] });
    return true;
  }
  if (req.method === 'DELETE' && url.pathname === '/__library/image') {
    const rel = url.searchParams.get('path') || '';
    const target = libraryTarget(rel);
    if (!target) { sendJson(res, 400, { error: '素材库路径不安全' }); return true; }
    if (!fs.existsSync(target)) { sendJson(res, 404, { error: '图片不存在' }); return true; }
    dropQuestionSource(rel);
    fs.unlinkSync(target);
    const data = readLibrary();
    data.items = data.items.filter(it => it.path !== rel);
    writeLibrary(data);
    sendJson(res, 200, { ok: true });
    return true;
  }
  return false;
}

// 题目图片可能落在素材库的任一分类下，按文件名同时查找
function findChallengeImage(name) {
  const direct = path.join(LIB_CHALLENGE_DIR, name);
  if (fs.existsSync(direct)) return direct;
  const question = readQuestions().find(q => path.basename(q.src) === name);
  if (!question) return null;
  const target = path.resolve(ROOT, question.src.replace(/^\.\//, ''));
  if (!inside(LIBRARY_DIR, target) || !fs.existsSync(target)) return null;
  return target;
}
function listChallengeImages() {
  const seen = new Set();
  const images = [];
  const add = file => {
    if (!file || seen.has(file)) return;
    seen.add(file);
    images.push({ name: path.basename(file), size: fs.statSync(file).size });
  };
  if (fs.existsSync(LIB_CHALLENGE_DIR)) {
    for (const entry of fs.readdirSync(LIB_CHALLENGE_DIR, { withFileTypes: true })) {
      if (entry.isFile() && validImageName(entry.name)) add(path.join(LIB_CHALLENGE_DIR, entry.name));
    }
  }
  for (const q of readQuestions()) {
    const target = path.resolve(ROOT, q.src.replace(/^\.\//, ''));
    if (inside(LIBRARY_DIR, target) && fs.existsSync(target)) add(target);
  }
  return images;
}

async function handleChallenge(req, res, url) {
  if (req.method === 'GET' && url.pathname === '/__challenge/state') {
    sendJson(res, 200, { questions: readQuestions(), images: listChallengeImages() });
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/__challenge/image') {
    const buffer = await readBody(req, MAX_IMAGE_SIZE);
    const extension = detectImage(buffer);
    if (!extension) { sendJson(res, 415, { error: '仅支持有效的 JPG、PNG、WebP 图片' }); return true; }
    const id = 'challenge-' + Date.now().toString(36) + '-' + crypto.randomBytes(3).toString('hex');
    const name = id + extension;
    fs.mkdirSync(LIB_CHALLENGE_DIR, { recursive: true });
    fs.writeFileSync(path.join(LIB_CHALLENGE_DIR, name), buffer, { flag: 'wx' });
    const rel = 'data/library/group/test/' + name;
    const data = readLibrary();
    data.items.push(makeLibraryItem(rel, 'group', 'test', {
      from: 'challenge-upload',
      why: '题库新增图片，仅用于测试'
    }));
    writeLibrary(data);
    sendJson(res, 200, { id, name, src: './' + rel });
    return true;
  }
  if (req.method === 'PUT' && url.pathname === '/__challenge/questions') {
    const body = await readBody(req, 1024 * 1024);
    let questions;
    try { questions = JSON.parse(body.toString('utf8')); }
    catch { sendJson(res, 400, { error: '题目 JSON 无法解析' }); return true; }
    writeQuestions(questions);
    sendJson(res, 200, { ok: true, count: questions.length });
    return true;
  }
  if (req.method === 'DELETE' && url.pathname === '/__challenge/image') {
    const name = url.searchParams.get('name') || '';
    if (!validImageName(name)) { sendJson(res, 400, { error: '图片文件名不安全' }); return true; }
    const target = findChallengeImage(name);
    if (!target) { sendJson(res, 404, { error: '图片不存在' }); return true; }
    const rel = path.relative(ROOT, target).split(path.sep).join('/');
    if (readQuestions().some(q => q.src === './' + rel)) {
      sendJson(res, 409, { error: '图片仍被题目引用，不能删除' });
      return true;
    }
    fs.unlinkSync(target);
    const data = readLibrary();
    const before = data.items.length;
    data.items = data.items.filter(it => it.path !== rel);
    if (data.items.length !== before) writeLibrary(data);
    sendJson(res, 200, { ok: true });
    return true;
  }
  return false;
}

async function handle(req, res) {
  let url;
  try { url = new URL(req.url, 'http://localhost'); }
  catch { sendJson(res, 400, { error: 'URL 无法解析' }); return; }

  if (url.pathname.startsWith('/__library/')) {
    if (await handleLibrary(req, res, url)) return;
  }

  if (url.pathname.startsWith('/__challenge/')) {
    if (await handleChallenge(req, res, url)) return;
  }

  if (req.method === 'POST' && url.pathname === '/__save') {
    const body = await readBody(req, 5 * 1024 * 1024);
    const rel = url.searchParams.get('path') || 'descriptors.json';
    const target = path.resolve(ROOT, rel);
    if (!inside(ROOT, target)) { sendJson(res, 403, { error: '路径超出项目目录' }); return; }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, body);
    sendJson(res, 200, { ok: true, bytes: body.length });
    return;
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') { sendJson(res, 405, { error: '不支持的请求方法' }); return; }
  let pathname;
  try { pathname = decodeURIComponent(url.pathname); }
  catch { sendJson(res, 400, { error: '路径无法解析' }); return; }
  if (pathname === '/') pathname = '/index.html';
  const file = path.resolve(ROOT, '.' + pathname);
  if (!inside(ROOT, file) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    res.writeHead(404); res.end('Not Found'); return;
  }
  res.writeHead(200, { 'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream' });
  if (req.method === 'HEAD') res.end();
  else fs.createReadStream(file).pipe(res);
}

http.createServer((req, res) => {
  handle(req, res).catch(error => {
    // 4xx 是预期的业务提示，不打堆栈
    if (!error.status || error.status >= 500) console.error(error);
    if (!res.headersSent) sendJson(res, error.status || 500, { error: error.message || '服务器错误' });
    else res.end();
  });
}).listen(PORT, HOST, () => console.log('serving on http://' + HOST + ':' + PORT));
