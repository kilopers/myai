'use strict';

/**
 * Терминальный мост: WebSocket ↔ SSH.
 *
 * Браузер (xterm.js) подключается к ws://.../term-ws?ticket=..., nginx
 * проксирует сюда. По тикету один раз запрашиваем SSH-креды у Laravel
 * (внутренний эндпоинт в docker-сети, X-Terminal-Token), открываем
 * SSH-сессию (ssh2) и гоняем байты в обе стороны. Пароль никогда не
 * доходит до браузера — только разовый тикет.
 *
 * Протокол входящих сообщений (JSON):
 *   {type:'init', cols, rows}  — первое сообщение, геометрия shell
 *   {type:'input', data}       — ввод пользователя → stdin ssh
 *   {type:'resize', cols, rows}
 *   {type:'ping'}
 * Исходящие: бинарные/текстовые данные ssh → сырым ws-фреймом,
 * служебные — JSON {type:'error'|'status', message}.
 *
 * Env: PORT (8080), API_URL (http://web), TERMINAL_INTERNAL_TOKEN.
 */

const http = require('node:http');
const { WebSocketServer } = require('ws');
const { Client } = require('ssh2');

const PORT = Number(process.env.PORT || 8080);
const API_URL = (process.env.API_URL || 'http://web').replace(/\/$/, '');
const TOKEN = process.env.TERMINAL_INTERNAL_TOKEN || '';

if (!TOKEN) {
  console.error('TERMINAL_INTERNAL_TOKEN не задан — мост не сможет обменять тикет, выходим.');
  process.exit(1);
}

/** Одноразовый обмен тикета на креды у Laravel. */
async function redeemTicket(ticket) {
  const res = await fetch(`${API_URL}/api/internal/terminal-tickets/${encodeURIComponent(ticket)}`, {
    headers: { 'X-Terminal-Token': TOKEN },
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) {
    const err = new Error(`ticket redeem failed: HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return res.json();
}

/** Читабельная причина ssh-ошибки для пользователя терминала. */
function sshErrorText(err) {
  const msg = String(err && err.message || err);
  if (/authentication failure/i.test(msg) || /all configured authentication methods failed/i.test(msg)) {
    return 'Ошибка аутентификации: неверный логин или пароль';
  }
  if (/ECONNREFUSED/.test(msg)) return 'Подключение отклонено удалённым хостом (порт закрыт?)';
  if (/passphrase/i.test(msg) || /no passphrase/i.test(msg) || /encrypted private/i.test(msg)) {
    return 'Ключ зашифрован: неверная или отсутствующая парольная фраза ключа';
  }
  if (/cannot parse|parseKey|unsupported key/i.test(msg)) {
    return 'Не удалось разобрать приватный ключ — проверьте формат (PEM/OpenSSH)';
  }
  if (/ETIMEDOUT|Timed out|timeout/i.test(msg)) return 'Таймаут подключения — хост недоступен';
  if (/EHOSTUNREACH|ENETUNREACH/.test(msg)) return 'Хост недостижим (сеть/маршрут)';
  if (/ENOTFOUND|EAI_AGAIN/.test(msg)) return 'Не удалось разрешить имя хоста (DNS)';
  return `Ошибка SSH: ${msg}`;
}

const server = http.createServer((req, res) => {
  // healthcheck для docker
  if (req.url === '/healthz') {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('ok');
    return;
  }
  res.writeHead(404);
  res.end();
});

const wss = new WebSocketServer({ server, maxPayload: 64 * 1024 });

wss.on('connection', (ws, req) => {
  const url = new URL(req.url, 'http://x');
  const ticket = url.searchParams.get('ticket') || '';

  const sendJson = (obj) => {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(obj));
  };
  const fatal = (message) => {
    sendJson({ type: 'error', message });
    ws.close();
  };

  if (!/^[A-Za-z0-9_-]{20,100}$/.test(ticket)) {
    fatal('Некорректный тикет сессии');
    return;
  }

  // Буфер ввода до готовности shell — пользователь мог начать печатать.
  let sshStream = null;
  let pendingInput = [];
  let cols = 80;
  let rows = 24;
  let closed = false;

  const closeAll = () => {
    if (closed) return;
    closed = true;
    try { if (sshStream) sshStream.close(); } catch {}
    try { conn && conn.end(); } catch {}
    try { ws.close(); } catch {}
  };

  ws.on('close', closeAll);
  ws.on('error', closeAll);

  ws.on('message', (raw, isBinary) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return; // вне протокола — игнорируем
    }
    if (msg.type === 'input' && typeof msg.data === 'string') {
      if (sshStream) sshStream.write(msg.data);
      else if (pendingInput.join('').length < 8192) pendingInput.push(msg.data);
    } else if (msg.type === 'resize' && sshStream) {
      const c = Number(msg.cols) | 0;
      const r = Number(msg.rows) | 0;
      if (c > 0 && r > 0 && c < 1000 && r < 1000) {
        cols = c;
        rows = r;
        try { sshStream.setWindow(rows, cols, 0, 0); } catch {}
      }
    } else if (msg.type === 'init') {
      const c = Number(msg.cols) | 0;
      const r = Number(msg.rows) | 0;
      if (c > 0 && r > 0) { cols = c; rows = r; }
    } else if (msg.type === 'ping') {
      sendJson({ type: 'pong' });
    }
  });

  let conn = null;

  redeemTicket(ticket).then((creds) => {
    if (closed) return;
    conn = new Client();
    conn.on('ready', () => {
      conn.shell(
        { term: 'xterm-256color', cols, rows },
        (err, stream) => {
          if (err) {
            fatal(`Не удалось открыть shell: ${err.message}`);
            conn.end();
            return;
          }
          sshStream = stream;
          for (const chunk of pendingInput) stream.write(chunk);
          pendingInput = [];

          stream.on('data', (data) => {
            if (ws.readyState === ws.OPEN) ws.send(data);
          });
          stream.stderr.on('data', (data) => {
            if (ws.readyState === ws.OPEN) ws.send(data);
          });
          stream.on('close', () => {
            sendJson({ type: 'status', message: 'Сессия закрыта удалённым хостом' });
            closeAll();
          });
        },
      );
    });
    conn.on('error', (err) => {
      fatal(sshErrorText(err));
    });
    conn.on('close', () => {
      if (!closed) {
        sendJson({ type: 'status', message: 'SSH-соединение закрыто' });
        closeAll();
      }
    });
    // Авторизация: ключ (с необязательной passphrase) и/или пароль —
    // что задано, то и передаём; ssh2 перебирает доступные методы.
    conn.connect({
      host: creds.host,
      port: creds.port || 22,
      username: creds.login,
      password: creds.password || undefined,
      privateKey: creds.private_key || undefined,
      passphrase: creds.key_passphrase || undefined,
      readyTimeout: 15000,
      keepaliveInterval: 30000,
      keepaliveCountMax: 3,
      // TODO(v2): TOFU-проверка host key — хранить fingerprint в справочнике
      hostVerifier: () => true,
    });
  }).catch((err) => {
    if (err && err.status === 410) fatal('Тикет сессии истёк или уже использован — переподключитесь');
    else if (err && err.status === 401) fatal('Ошибка авторизации терминального сервиса');
    else fatal(`Не удалось получить параметры подключения: ${err.message}`);
  });
});

server.listen(PORT, () => {
  console.log(`terminal bridge listening on :${PORT}`);
});
