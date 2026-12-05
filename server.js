// Basit Discord benzeri sohbet sunucusu. Hiçbir ek paket gerektirmez.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;

// Kanal isimlerini buradan değiştirebilirsin (8 kanal)
const CHAT_CHANNELS = Array.from({ length: 8 }, (_, i) => 'sohbet-' + (i + 1));

// Kimsenin yazamadığı bilgilendirme kanalı. Yazıyı aşağıdan değiştirebilirsin.
const INFO_CHANNEL = 'bilgilendirme';
const INFO_TEXT = 'Zaman Zaman Siteye Güncellemeler Gelicektir';
const CHANNELS = [INFO_CHANNEL, ...CHAT_CHANNELS];

// Silme komutunun şifresi: Render'da Environment kısmından ADMIN_PASSWORD olarak ekle
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';

const MAX_HISTORY = 100;                 // kanal başına saklanan mesaj
const MAX_BODY = 15 * 1024 * 1024;       // istek başına en fazla veri
const MAX_IMAGE = 2.5 * 1024 * 1024;     // fotoğraf başına
const MAX_AVATAR = 150 * 1024;           // profil fotoğrafı başına
const MAX_IMAGE_TOTAL = 100 * 1024 * 1024;
const MAX_AVATAR_TOTAL = 30 * 1024 * 1024;
const MAX_FILE = 10 * 1024 * 1024;       // dosya başına
const MAX_FILE_TOTAL = 100 * 1024 * 1024;
const MAX_CLIENTS = 300;

const history = Object.fromEntries(CHANNELS.map((c) => [c, []]));
history[INFO_CHANNEL].push({
  id: 'info', channel: INFO_CHANNEL, user: { id: 'info', name: 'Bilgilendirme', avatar: null },
  text: INFO_TEXT, image: null, file: null, time: Date.now(),
});
const clients = new Map(); // gizli anahtar -> kullanıcı

function createStore(limit) {
  const map = new Map();
  let total = 0;
  return {
    add(buf, type) {
      const id = crypto.createHash('sha256').update(buf).digest('hex').slice(0, 32);
      if (!map.has(id)) {
        map.set(id, { buf, type });
        total += buf.length;
        // Sınır aşılınca en eskiler silinir
        for (const [key, value] of map) {
          if (total <= limit) break;
          map.delete(key);
          total -= value.buf.length;
        }
      }
      return id;
    },
    get: (id) => map.get(id),
    remove(id) {
      const value = map.get(id);
      if (value) { total -= value.buf.length; map.delete(id); }
    },
  };
}
const images = createStore(MAX_IMAGE_TOTAL);
const avatars = createStore(MAX_AVATAR_TOTAL);

// Dosyalar da hafızada tutulur, sınır aşılınca en eskiler silinir
const files = new Map();
function addFile(buf, name) {
  const id = crypto.randomBytes(16).toString('hex');
  files.set(id, { buf, name });
  let total = [...files.values()].reduce((sum, f) => sum + f.buf.length, 0);
  for (const [key, value] of files) {
    if (total <= MAX_FILE_TOTAL) break;
    files.delete(key);
    total -= value.buf.length;
  }
  return id;
}

function decodeFile(file) {
  if (!file || typeof file.data !== 'string') return null;
  const comma = file.data.indexOf(',');
  if (!file.data.startsWith('data:') || comma < 0) return null;
  const buf = Buffer.from(file.data.slice(comma + 1), 'base64');
  if (!buf.length || buf.length > MAX_FILE) return null;
  // İsimden yol işaretleri ve görünmez karakterler temizlenir
  const name = String(file.name || '').replace(/[\\/\p{C}]/gu, '').trim().slice(-100).replace(/^[\uDC00-\uDFFF]/, '') || 'dosya';
  return { buf, name };
}

// Yalnızca gerçek PNG / JPG / GIF / WEBP dosyaları kabul edilir
function decodeImage(dataUrl, maxSize) {
  if (typeof dataUrl !== 'string') return null;
  const match = /^data:image\/[a-z]+;base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl);
  if (!match) return null;
  const buf = Buffer.from(match[1], 'base64');
  if (buf.length > maxSize || buf.length < 12) return null;
  const hex = buf.subarray(0, 4).toString('hex');
  let type = null;
  if (hex === '89504e47') type = 'image/png';
  else if (hex.startsWith('ffd8ff')) type = 'image/jpeg';
  else if (hex === '47494638') type = 'image/gif';
  else if (hex === '52494646' && buf.toString('ascii', 8, 12) === 'WEBP') type = 'image/webp';
  return type ? { buf, type } : null;
}

const send = (res, event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
const broadcast = (event, data) => clients.forEach((c) => c.name && send(c.res, event, data));
const publicUser = (c) => ({ id: c.id, name: c.name, avatar: c.avatar });
const sendUsers = () => broadcast('users', [...clients.values()].filter((c) => c.name).map(publicUser));

function json(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) { reject(new Error('Dosya çok büyük')); req.destroy(); return; }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { reject(new Error('Geçersiz istek')); }
    });
    req.on('error', reject);
  });
}

function openStream(req, res) {
  if (clients.size >= MAX_CLIENTS) return json(res, 503, { error: 'Sunucu dolu' });
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    'X-Accel-Buffering': 'no',
    Connection: 'keep-alive',
  });
  const key = crypto.randomBytes(24).toString('hex');
  const client = { id: crypto.randomBytes(6).toString('hex'), name: null, avatar: null, res, times: [] };
  clients.set(key, client);
  send(res, 'hello', { key, id: client.id, channels: CHANNELS, readonly: INFO_CHANNEL });
  const ping = setInterval(() => res.write(': ping\n\n'), 20000);
  req.on('close', () => { clearInterval(ping); clients.delete(key); sendUsers(); });
}

// /sil ŞİFRE -> bulunulan kanalı, /sil hepsi ŞİFRE -> bütün kanalları temizler
function clearCommand(res, channel, text) {
  if (!ADMIN_PASSWORD) return json(res, 403, { error: 'Silme kapalı: ADMIN_PASSWORD ayarlanmamış' });
  let password = text.slice('/sil'.length).trim();
  const all = password.startsWith('hepsi ');
  if (all) password = password.slice('hepsi '.length).trim();
  if (password !== ADMIN_PASSWORD) return json(res, 403, { error: 'Şifre yanlış. Kullanım: /sil ŞİFRE veya /sil hepsi ŞİFRE' });
  const targets = all ? CHAT_CHANNELS : [channel];
  const removed = targets.flatMap((c) => history[c].splice(0));
  const used = new Set(Object.values(history).flat().map((m) => m.image));
  for (const m of removed) {
    if (m.file) files.delete(m.file.url.split('/').pop());
    if (m.image && !used.has(m.image)) images.remove(m.image.split('/').pop());
  }
  broadcast('clear', targets);
  return json(res, 200, { ok: true });
}

async function handlePost(req, res, route) {
  const body = await readJson(req);
  const client = body && clients.get(body.key);
  if (!client) return json(res, 401, { error: 'Bağlantı koptu, sayfayı yenile' });

  const now = Date.now();
  client.times = client.times.filter((t) => now - t < 10000);
  if (client.times.length >= 15) return json(res, 429, { error: 'Çok hızlısın, biraz bekle' });
  client.times.push(now);

  if (route === '/profile') {
    const name = String(body.name || '').replace(/\s+/g, ' ').trim().slice(0, 24);
    if (!name) return json(res, 400, { error: 'Bir isim yaz' });
    if (body.avatar) {
      const img = decodeImage(body.avatar, MAX_AVATAR);
      if (!img) return json(res, 400, { error: 'Profil fotoğrafı geçersiz veya çok büyük' });
      client.avatar = '/avatar/' + avatars.add(img.buf, img.type);
    } else {
      client.avatar = null;
    }
    const firstTime = !client.name;
    client.name = name;
    if (firstTime) send(client.res, 'history', history);
    sendUsers();
    return json(res, 200, { ok: true });
  }

  if (!client.name) return json(res, 400, { error: 'Önce isim yaz' });
  if (!CHANNELS.includes(body.channel)) return json(res, 400, { error: 'Kanal yok' });
  if (body.channel === INFO_CHANNEL) return json(res, 403, { error: 'Bu kanala yazılamaz' });
  const text = String(body.text || '').trim().slice(0, 2000);
  // Komut sohbete yazılmaz, böylece şifreyi kimse görmez
  if (/^\/sil(\s|$)/i.test(text)) return clearCommand(res, body.channel, text);
  let image = null;
  if (body.image) {
    const img = decodeImage(body.image, MAX_IMAGE);
    if (!img) return json(res, 400, { error: 'Fotoğraf geçersiz veya çok büyük (en fazla 2.5 MB)' });
    image = '/image/' + images.add(img.buf, img.type);
  }
  let file = null;
  if (body.file) {
    const f = decodeFile(body.file);
    if (!f) return json(res, 400, { error: 'Dosya boş veya çok büyük (en fazla 10 MB)' });
    file = { url: '/file/' + addFile(f.buf, f.name), name: f.name, size: f.buf.length };
  }
  if (!text && !image && !file) return json(res, 400, { error: 'Boş mesaj' });

  const message = { id: crypto.randomUUID(), channel: body.channel, user: publicUser(client), text, image, file, time: now };
  const list = history[body.channel];
  list.push(message);
  if (list.length > MAX_HISTORY) list.shift();
  broadcast('message', message);
  return json(res, 200, { ok: true });
}

http.createServer(async (req, res) => {
  const url = req.url.split('?')[0];
  res.setHeader('X-Content-Type-Options', 'nosniff');
  try {
    if (req.method === 'GET') {
      if (url === '/') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        return res.end(fs.readFileSync(path.join(__dirname, 'index.html')));
      }
      if (url === '/events') return openStream(req, res);
      const download = /^\/file\/([a-f0-9]{32})$/.exec(url);
      if (download && files.has(download[1])) {
        const { buf, name } = files.get(download[1]);
        const encoded = encodeURIComponent(name).replace(/['()*]/g, (c) => '%' + c.charCodeAt(0).toString(16));
        // Dosyalar tarayıcıda açılmaz, her zaman indirilir
        res.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'Content-Disposition': "attachment; filename*=UTF-8''" + encoded,
          'Content-Length': buf.length,
        });
        return res.end(buf);
      }
      const match = /^\/(image|avatar)\/([a-f0-9]{32})$/.exec(url);
      if (match) {
        const file = (match[1] === 'image' ? images : avatars).get(match[2]);
        if (file) {
          res.writeHead(200, { 'Content-Type': file.type, 'Cache-Control': 'public, max-age=86400' });
          return res.end(file.buf);
        }
      }
    }
    if (req.method === 'POST' && (url === '/profile' || url === '/message')) {
      return await handlePost(req, res, url);
    }
    json(res, 404, { error: 'Bulunamadı' });
  } catch (err) {
    if (!res.headersSent) json(res, 400, { error: err.message });
  }
}).listen(PORT, '0.0.0.0', () => console.log('Sunucu çalışıyor, port ' + PORT));