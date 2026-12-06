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
    if (typeof q.src !== 'string' || sources.has(q.src) || !q.src.startsWith('./data/challenge/')) {
      throw Object.assign(new Error('题目图片路径重复或不正确'), { status: 400 });
    }
    const name = q.src.slice('./data/challenge/'.length);
    if (!validImageName(name) || !fs.existsSync(path.join(CHALLENGE_DIR, name))) {
      throw Object.assign(new Error('题目图片不存在或文件名不安全：' + name), { status: 400 });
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

async function handleChallenge(req, res, url) {
  if (req.method === 'GET' && url.pathname === '/__challenge/state') {
    const images = fs.readdirSync(CHALLENGE_DIR, { withFileTypes: true })
      .filter(entry => entry.isFile() && validImageName(entry.name))
      .map(entry => ({ name: entry.name, size: fs.statSync(path.join(CHALLENGE_DIR, entry.name)).size }));
    sendJson(res, 200, { questions: readQuestions(), images });
    return true;
  }
  if (req.method === 'POST' && url.pathname === '/__challenge/image') {
    const buffer = await readBody(req, MAX_IMAGE_SIZE);
    const extension = detectImage(buffer);
    if (!extension) { sendJson(res, 415, { error: '仅支持有效的 JPG、PNG、WebP 图片' }); return true; }
    const id = 'challenge-' + Date.now().toString(36) + '-' + crypto.randomBytes(3).toString('hex');
    const name = id + extension;
    const target = path.join(CHALLENGE_DIR, name);
    fs.mkdirSync(CHALLENGE_DIR, { recursive: true });
    fs.writeFileSync(target, buffer, { flag: 'wx' });
    sendJson(res, 200, { id, name, src: './data/challenge/' + name });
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
    if (readQuestions().some(q => q.src === './data/challenge/' + name)) {
      sendJson(res, 409, { error: '图片仍被题目引用，不能删除' });
      return true;
    }
    const target = path.join(CHALLENGE_DIR, name);
    if (!fs.existsSync(target)) { sendJson(res, 404, { error: '图片不存在' }); return true; }
    fs.unlinkSync(target);
    sendJson(res, 200, { ok: true });
    return true;
  }
  return false;
}

async function handle(req, res) {
  let url;
  try { url = new URL(req.url, 'http://localhost'); }
  catch { sendJson(res, 400, { error: 'URL 无法解析' }); return; }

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
    console.error(error);
    if (!res.headersSent) sendJson(res, error.status || 500, { error: error.message || '服务器错误' });
    else res.end();
  });
}).listen(PORT, HOST, () => console.log('serving on http://' + HOST + ':' + PORT));
