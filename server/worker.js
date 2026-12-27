// Server kecil AI Content Studio Pro — login, saldo token, render lewat kie.ai.
// Key kie.ai HANYA ada di server (env.KIE_API_KEY), tidak pernah dikirim ke pembeli.
// Harga token: 1 token = 1 kredit kie.ai. Video 15 detik = 90 token.

const KIE_BASE = 'https://api.kie.ai/api/v1';
const TOKEN_PER_DETIK = 6; // Muse Video 2 di kie.ai: 6 kredit/detik
const HARGA_VIDEO = { 'muse/video-2-0': 6, 'bytedance/seedance-2-6-flash': 20, 'kling/v3-turbo-text-to-video': 24 };
const HARGA_CHAT = { 'claude-sonnet-5-6': 3, 'claude-opus-5-6': 8 };
const HARGA_FOTO = { 'muse/image-2-0': 2, 'nano-banana-3': 5 };

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Content-Type, Authorization', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS' },
  });
}
const err = (msg, status = 400) => json({ ok: false, error: msg }, status);

async function sha256(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
}
async function hashPassword(password, salt) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', salt: new TextEncoder().encode(salt), iterations: 100000, hash: 'SHA-256' }, key, 256);
  return [...new Uint8Array(bits)].map(b => b.toString(16).padStart(2, '0')).join('');
}
async function makeSession(env, user) {
  const payload = btoa(JSON.stringify({ id: user.id, email: user.email, role: user.role, exp: Date.now() + 30 * 24 * 3600 * 1000 }));
  const sig = await sha256(payload + '.' + env.SESSION_SECRET);
  return payload + '.' + sig;
}
async function readSession(env, req) {
  const auth = req.headers.get('Authorization') || '';
  const token = auth.replace(/^Bearer\s+/i, '');
  const [payload, sig] = token.split('.');
  if (!payload || !sig) return null;
  if (await sha256(payload + '.' + env.SESSION_SECRET) !== sig) return null;
  try {
    const data = JSON.parse(atob(payload));
    if (data.exp < Date.now()) return null;
    return data;
  } catch { return null; }
}

async function kie(env, path, options = {}) {
  const r = await fetch(KIE_BASE + path, {
    ...options,
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + env.KIE_API_KEY, ...(options.headers || {}) },
  });
  return r.json().catch(() => ({}));
}

export default {
  async fetch(req, env) {
    if (req.method === 'OPTIONS') return json({ ok: true });
    const url = new URL(req.url);
    const path = url.pathname;
    if (path.startsWith('/api/files')) {
      const session = await readSession(env, req);
      if (!session) return err('Silakan masuk dulu.', 401);
      if (!env.FILES) return err('Gudang file belum dipasang.', 501);
      const prefix = 'user-' + session.id + '/';
      if (path === '/api/files' && req.method === 'GET') {
        const list = await env.FILES.list({ prefix });
        const files = list.objects.map(o => ({ name: o.key.slice(prefix.length), size: o.size, uploaded: o.uploaded }));
        return json({ ok: true, files, totalSize: files.reduce((a,f)=>a+f.size,0) });
      }
      if (path === '/api/files/upload' && req.method === 'POST') {
        const name = (url.searchParams.get('name') || 'file').replace(/[^a-zA-Z0-9._-]/g, '_');
        await env.FILES.put(prefix + name, req.body, { httpMetadata: { contentType: req.headers.get('Content-Type') || 'application/octet-stream' } });
        return json({ ok: true, name });
      }
      if (path === '/api/files/get' && req.method === 'GET') {
        const name = (url.searchParams.get('name') || '').replace(/[^a-zA-Z0-9._-]/g, '_');
        const obj = await env.FILES.get(prefix + name);
        if (!obj) return err('File tidak ditemukan.', 404);
        return new Response(obj.body, { headers: { 'Content-Type': obj.httpMetadata?.contentType || 'application/octet-stream', 'Access-Control-Allow-Origin': '*' } });
      }
      if (path === '/api/files/delete' && req.method === 'POST') {
        const b = await req.json().catch(() => ({}));
        const name = String(b.name || '').replace(/[^a-zA-Z0-9._-]/g, '_');
        await env.FILES.delete(prefix + name);
        return json({ ok: true });
      }
      return err('Tidak dikenal.', 404);
    }
    const body = req.method === 'POST' ? await req.json().catch(() => ({})) : {};

    // --- Daftar akun pembeli ---
    if (path === '/api/register' && req.method === 'POST') {
      const email = String(body.email || '').trim().toLowerCase();
      const password = String(body.password || '');
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return err('Email tidak valid.');
      if (password.length < 8) return err('Kata sandi minimal 8 huruf/angka.');
      const salt = crypto.randomUUID();
      const hash = await hashPassword(password, salt);
      try {
        await env.DB.prepare('INSERT INTO users (email, pass_hash, salt, role, tokens) VALUES (?, ?, ?, ?, 0)')
          .bind(email, hash, salt, 'buyer').run();
      } catch { return err('Email sudah terdaftar, silakan masuk.', 409); }
      const user = await env.DB.prepare('SELECT id, email, role, tokens FROM users WHERE email = ?').bind(email).first();
      return json({ ok: true, token: await makeSession(env, user), user });
    }

    // --- Masuk ---
    if (path === '/api/login' && req.method === 'POST') {
      const email = String(body.email || '').trim().toLowerCase();
      const user = await env.DB.prepare('SELECT * FROM users WHERE email = ?').bind(email).first();
      if (!user) return err('Email atau kata sandi salah.', 401);
      const hash = await hashPassword(String(body.password || ''), user.salt);
      if (hash !== user.pass_hash) return err('Email atau kata sandi salah.', 401);
      const safe = { id: user.id, email: user.email, role: user.role, tokens: user.tokens };
      return json({ ok: true, token: await makeSession(env, user), user: safe });
    }

    if (path === '/api/download' && req.method === 'GET') {
      const target = url.searchParams.get('url') || '';
      const name = (url.searchParams.get('name') || 'hasil').replace(/[^a-zA-Z0-9._-]/g, '_');
      if (!/^https:\/\/[a-z0-9.-]*(kie\.ai|redpandaai\.co|cloudfront\.net|amazonaws\.com)\//i.test(target)) return err('Tautan tidak diizinkan.', 400);
      const r = await fetch(target);
      if (!r.ok) return err('File tidak ditemukan.', 404);
      return new Response(r.body, { headers: { 'Content-Type': r.headers.get('Content-Type') || 'application/octet-stream', 'Content-Disposition': 'attachment; filename="' + name + '"', 'Access-Control-Allow-Origin': '*' } });
    }
    const session = await readSession(env, req);
    if (!session) return err('Silakan masuk dulu.', 401);
    const me = await env.DB.prepare('SELECT id, email, role, tokens FROM users WHERE id = ?').bind(session.id).first();
    if (!me) return err('Akun tidak ditemukan.', 401);

    // --- Profil & saldo token ---
    if (path === '/api/me') return json({ ok: true, user: me });
    if (path === '/api/history' && req.method === 'GET') {
      const rows = await env.DB.prepare('SELECT biaya, durasi, status, created_at FROM renders WHERE user_id = ? ORDER BY id DESC LIMIT 50').bind(me.id).all();
      return json({ ok: true, history: rows.results || [] });
    }

    // --- Render video: potong token dulu, baru panggil kie.ai ---
    if (path === '/api/render' && req.method === 'POST') {
      const durasi = Math.min(30, Math.max(5, Number(body.duration) || 15));
      const biaya = durasi * (HARGA_VIDEO[body.model] || TOKEN_PER_DETIK);
      const prompt = String(body.prompt || '').trim();
      if (!prompt) return err('Prompt kosong.');
      if (me.role !== 'owner' && me.tokens < biaya) return err('Token tidak cukup. Biaya ' + biaya + ' token, saldo ' + me.tokens + '.', 402);
      if (me.role !== 'owner') {
        const upd = await env.DB.prepare('UPDATE users SET tokens = tokens - ? WHERE id = ? AND tokens >= ?').bind(biaya, me.id, biaya).run();
        if (!upd.meta.changes) return err('Token tidak cukup.', 402);
      }
      const res = await kie(env, '/jobs/createTask', {
        method: 'POST',
        body: JSON.stringify({ model: body.model || 'muse/video-2-0', input: body.input || { prompt, ratio: body.ratio || '9:16', duration: durasi, resolution: '720p' } }),
      });
      const taskId = res?.data?.taskId || res?.data?.task_id || res?.taskId;
      if (!taskId) {
        // Gagal dari sistem: token dikembalikan.
        if (me.role !== 'owner') await env.DB.prepare('UPDATE users SET tokens = tokens + ? WHERE id = ?').bind(biaya, me.id).run();
        return err('Render gagal dimulai, credit dikembalikan. ' + (res?.msg || res?.message || ''), 502);
      }
      await env.DB.prepare('INSERT INTO renders (user_id, task_id, biaya, durasi, status) VALUES (?, ?, ?, ?, ?)')
        .bind(me.id, taskId, me.role === 'owner' ? 0 : biaya, durasi, 'processing').run();
      return json({ ok: true, taskId, biaya: me.role === 'owner' ? 0 : biaya });
    }

    // --- Cek hasil render ---
    if (path === '/api/render/status' && req.method === 'GET') {
      const taskId = url.searchParams.get('taskId') || '';
      const row = await env.DB.prepare('SELECT * FROM renders WHERE task_id = ? AND user_id = ?').bind(taskId, me.id).first();
      if (!row) return err('Render tidak ditemukan.', 404);
      const res = await kie(env, '/jobs/recordInfo?taskId=' + encodeURIComponent(taskId));
      const state = res?.data?.state || res?.data?.status || 'processing';
      let videoUrl = null;
      try { videoUrl = JSON.parse(res?.data?.resultJson || '{}')?.resultUrls?.[0] || null; } catch {}
      if ((state === 'fail' || state === 'failed') && row.status !== 'failed') {
        await env.DB.prepare("UPDATE renders SET status = 'failed' WHERE id = ?").bind(row.id).run();
        if (row.biaya > 0) await env.DB.prepare('UPDATE users SET tokens = tokens + ? WHERE id = ?').bind(row.biaya, me.id).run();
      }
      if (videoUrl) await env.DB.prepare("UPDATE renders SET status = 'done' WHERE id = ?").bind(row.id).run();
      return json({ ok: true, state, videoUrl, failMsg: res?.data?.failMsg || res?.msg || '' });
    }

    // --- Otak cerita pembeli: teks lewat server, 3 credit per generate ---
    if (path === '/api/text' && req.method === 'POST') {
      const biaya = HARGA_CHAT[body.model] || 3;
      if (me.role !== 'owner' && me.tokens < biaya) return err('Token tidak cukup. Biaya ' + biaya + ' token, saldo ' + me.tokens + '.', 402);
      if (me.role !== 'owner') {
        const upd = await env.DB.prepare('UPDATE users SET tokens = tokens - ? WHERE id = ? AND tokens >= ?').bind(biaya, me.id, biaya).run();
        if (!upd.meta.changes) return err('Token tidak cukup.', 402);
      }
      const r = await fetch('https://api.kie.ai/claude/v1/messages', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + env.KIE_API_KEY },
        body: JSON.stringify({ model: HARGA_CHAT[body.model] ? body.model : 'claude-sonnet-5-6', max_tokens: 4000, system: String(body.system || ''), messages: [{ role: 'user', content: String(body.prompt || '') }] }),
      });
      const d = await r.json().catch(() => ({}));
      const text = (d.content || []).map(c => c.text || '').join('').trim();
      if (!text) {
        if (me.role !== 'owner') await env.DB.prepare('UPDATE users SET tokens = tokens + ? WHERE id = ?').bind(biaya, me.id).run();
        return err('AI cerita gagal, token dikembalikan. Coba lagi.', 502);
      }
      return json({ ok: true, text, biaya: me.role === 'owner' ? 0 : biaya });
    }

    // --- Foto pembeli Muse Image: modal 1 credit, dipotong 2 ---
    if (path === '/api/image' && req.method === 'POST') {
      const biaya = HARGA_FOTO[body.model] || 2;
      if (me.role !== 'owner' && me.tokens < biaya) return err('Token tidak cukup. Biaya ' + biaya + ' token, saldo ' + me.tokens + '.', 402);
      if (me.role !== 'owner') {
        const upd = await env.DB.prepare('UPDATE users SET tokens = tokens - ? WHERE id = ? AND tokens >= ?').bind(biaya, me.id, biaya).run();
        if (!upd.meta.changes) return err('Token tidak cukup.', 402);
      }
      let refUrl = null;
      if (body.imageDataUrl && String(body.imageDataUrl).startsWith('data:')) {
        try {
          const [meta, b64] = String(body.imageDataUrl).split(',');
          const mime = (meta.match(/data:([^;]+)/) || [])[1] || 'image/jpeg';
          const bytes = Uint8Array.from(atob(b64), c => c.charCodeAt(0));
          const fd = new FormData();
          fd.append('file', new Blob([bytes], { type: mime }), 'referensi.jpg');
          fd.append('uploadPath', 'studio-pembeli');
          fd.append('fileName', 'referensi.jpg');
          const up = await fetch('https://kieai.redpandaai.co/api/file-stream-upload', { method: 'POST', headers: { Authorization: 'Bearer ' + env.KIE_API_KEY }, body: fd });
          const uj = await up.json().catch(() => ({}));
          refUrl = uj?.data?.downloadUrl || uj?.data?.fileUrl || uj?.data?.url || uj?.fileUrl || null;
        } catch {}
      }
      const fotoModel = HARGA_FOTO[body.model] ? body.model : 'muse/image-2-0';
      const res = await kie(env, '/jobs/createTask', {
        method: 'POST',
        body: JSON.stringify({ model: fotoModel, input: { prompt: String(body.prompt || '') + '\nAspect ratio: ' + (body.aspect || '9:16') + '. Photorealistic, strictly no watermark or unwanted text.' + (refUrl ? ' Keep the exact same character from @Image1: same face, same clothes, same body.' : ''), aspect_ratio: body.aspect || '9:16', ...(refUrl ? (fotoModel.startsWith('muse/') ? { images: [refUrl] } : { image_urls: [refUrl] }) : {}) } }),
      });
      const taskId = res?.data?.taskId;
      if (!taskId) {
        if (me.role !== 'owner') await env.DB.prepare('UPDATE users SET tokens = tokens + ? WHERE id = ?').bind(biaya, me.id).run();
        return err('Foto gagal dimulai, credit dikembalikan. ' + (res?.msg || res?.message || ''), 502);
      }
      await env.DB.prepare('INSERT INTO renders (user_id, task_id, biaya, durasi, status) VALUES (?, ?, ?, 0, ?)')
        .bind(me.id, taskId, me.role === 'owner' ? 0 : biaya, 'processing').run();
      return json({ ok: true, taskId, biaya: me.role === 'owner' ? 0 : biaya });
    }

    // --- Khusus pemilik: aktifkan token pembeli sesudah pembayaran manual ---
    if (path === '/api/admin/add-tokens' && req.method === 'POST') {
      if (me.role !== 'owner') return err('Hanya pemilik.', 403);
      const email = String(body.email || '').trim().toLowerCase();
      const jumlah = Math.floor(Number(body.tokens) || 0);
      if (jumlah <= 0) return err('Jumlah token tidak valid.');
      const upd = await env.DB.prepare('UPDATE users SET tokens = tokens + ? WHERE email = ?').bind(jumlah, email).run();
      if (!upd.meta.changes) return err('Pembeli tidak ditemukan.', 404);
      return json({ ok: true, email, ditambah: jumlah });
    }

    // --- Khusus pemilik: daftar pembeli & saldo ---
    if (path === '/api/admin/users' && req.method === 'GET') {
      if (me.role !== 'owner') return err('Hanya pemilik.', 403);
      const rows = await env.DB.prepare('SELECT id, email, role, tokens FROM users ORDER BY id').all();
      return json({ ok: true, users: rows.results });
    }

    return err('Tidak ditemukan.', 404);
  },
};
