'use strict';

/**
 * Терминальный мост: WebSocket ↔ SSH/RDP с персистентными сессиями.
 *
 * Браузер (xterm.js / guacamole-common-js) подключается к ws /term-ws
 * или /rdp-ws с одноразовым тикетом, мост обменивает его на креды у
 * Laravel (X-Terminal-Token) и поднимает upstream-сессию. Пароли
 * никогда не доходят до браузера.
 *
 * Персистентность (v1.12.0): у подключения может быть задан
 * session_timeout (минуты). Пока он не нулевой, уход всех браузерных
 * клиентов НЕ убивает upstream-сессию: SSH-shell продолжает работать
 * (команды выполняются), RDP-сессия держится holder-подключением к
 * guacd. Возврат в течение таймаута — мгновенное переподключение:
 * SSH — реплей буфера вывода, RDP — join к живому соединению guacd
 * по uuid (guacd сам синхронизирует состояние экрана новичку —
 * проверено стендом). Без активности дольше таймаута сессия
 * добивается. Таймаут 0/NULL — прежнее поведение (умирает со вкладкой).
 *
 * Протокол входящих сообщений SSH (JSON):
 *   {type:'init', cols, rows}  — первое сообщение, геометрия shell
 *   {type:'input', data}       — ввод пользователя → stdin ssh
 *   {type:'resize', cols, rows}
 *   {type:'ping'}
 * Исходящие: бинарные/текстовые данные ssh → сырым ws-фреймом,
 * служебные — JSON {type:'error'|'status', message}.
 *
 * Env: PORT (8080), API_URL (http://web), TERMINAL_INTERNAL_TOKEN,
 * GUACD_HOST/GUACD_PORT.
 */

const http = require('node:http');
const net = require('node:net');
const { WebSocketServer } = require('ws');
const { Client } = require('ssh2');

const PORT = Number(process.env.PORT || 8080);
const API_URL = (process.env.API_URL || 'http://web').replace(/\/$/, '');
const TOKEN = process.env.TERMINAL_INTERNAL_TOKEN || '';
const GUACD_HOST = process.env.GUACD_HOST || 'guacd';
const GUACD_PORT = Number(process.env.GUACD_PORT || 4822);

// Сколько байт храним для реплея SSH-сеанса при переподключении:
// ~несколько экранов плотного текста + скроллбэк
const SSH_REPLAY_CAP = 256 * 1024;

/** Короткий лог с меткой времени — диагностика жизненного цикла сессий. */
function log(...args) {
  console.log(new Date().toISOString(), ...args);
}

/**
 * Детекция полуоткрытых (зомби) ws-соединений протокольными ping-фреймами
 * (v1.11.6): мобильные сети рвут TCP молча — ни close, ни error не
 * приходят, а мост держит дорогую upstream-сессию (guacd/ssh) и шлёт
 * кадры в никуда. Браузеры отвечают pong на ws-ping автоматически (RFC
 * 6455) — живое соединение доказывает себя без поддержки со стороны
 * клиентского кода. Нет pong за ~3 интервала — terminate.
 */
function attachZombieWatchdog(ws, label) {
  let alive = true;
  ws.on('pong', () => { alive = true; });
  const timer = setInterval(() => {
    if (!alive) {
      log(`${label}: нет pong — зомби, разрываю`);
      try { ws.terminate(); } catch {}
      clearInterval(timer);
      return;
    }
    alive = false;
    try { ws.ping(); } catch { /* сокет уже мёртв */ }
  }, 10000);
  ws.on('close', () => clearInterval(timer));
  ws.on('error', () => clearInterval(timer));
  return timer;
}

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

// Два ws-эндпоинта на одном http-сервере: /term-ws — SSH (xterm.js),
// /rdp-ws — RDP (guacamole protocol к guacd). noServer + ручной upgrade,
// чтобы маршрутизировать по пути.
const wssSsh = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
// clipboard-синк клиента guacamole может быть крупным
const wssRdp = new WebSocketServer({ noServer: true, maxPayload: 4 * 1024 * 1024 });

server.on('upgrade', (req, socket, head) => {
  const { pathname } = new URL(req.url, 'http://x');
  const wss = pathname === '/rdp-ws' ? wssRdp : pathname === '/term-ws' ? wssSsh : null;
  if (!wss) {
    socket.destroy();
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
});

/** Ключ сессии в реестре: id подключения (оно юзер-овндленое — коллизий
 * между пользователями нет); на частично развёрнутом стеке без
 * connection_id в тикете — запасной ключ по координатам хоста. */
function sessionKey(kind, creds) {
  if (creds.connection_id) return `${kind}:${creds.connection_id}`;
  return `${kind}:${creds.host}:${creds.port || 0}:${creds.login || ''}`;
}

/* ============================ SSH ============================ */

/** Реестр живых SSH-сессий: key → session. */
const sshSessions = new Map();

/**
 * Полное уничтожение SSH-сессии: upstream + все присоединённые клиенты.
 * Идемпотентно.
 */
function destroySshSession(session, reason) {
  if (session.destroyed) return;
  session.destroyed = true;
  log(`ssh ${session.key}: уничтожена (${reason})`);
  if (session.idleTimer) clearTimeout(session.idleTimer);
  sshSessions.delete(session.key);
  try { if (session.stream) session.stream.close(); } catch {}
  try { if (session.conn) session.conn.end(); } catch {}
  for (const client of session.clients) {
    try {
      if (client.readyState === client.OPEN) {
        client.send(JSON.stringify({ type: 'status', message: 'Сессия завершена' }));
        client.close();
      }
    } catch { /* уже мёртв */ }
  }
  session.clients.clear();
}

/**
 * Вывод shell → реплей-буфер (кольцевой по байтам) + вещание всем
 * присоединённым браузерам.
 */
function sshBroadcast(session, data) {
  session.buffer.push(data);
  session.bufferBytes += data.length;
  while (session.bufferBytes > SSH_REPLAY_CAP && session.buffer.length > 1) {
    session.bufferBytes -= session.buffer.shift().length;
  }
  for (const client of session.clients) {
    try {
      if (client.readyState === client.OPEN) client.send(data);
    } catch { /* клиент сам отвалится по error/close */ }
  }
}

wssSsh.on('connection', (ws, req) => {
  const url = new URL(req.url, 'http://x');
  const ticket = url.searchParams.get('ticket') || '';

  const sendJson = (obj) => {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(obj));
  };
  const fatal = (message) => {
    sendJson({ type: 'error', message });
    try { ws.close(); } catch {}
  };

  if (!/^[A-Za-z0-9_-]{20,100}$/.test(ticket)) {
    fatal('Некорректный тикет сессии');
    return;
  }

  const tag = `ssh …${ticket.slice(-4)}`;
  attachZombieWatchdog(ws, tag);

  let session = null; // назначается при attach/create
  let detached = false;
  let pendingInput = []; // ввод до готовности stream
  let cols = 80;
  let rows = 24;

  // Уход браузера — это DETACH, а не смерть сессии: при ненулевом
  // таймауте upstream продолжает жить и ждать возврата (v1.12.0)
  const detach = () => {
    if (detached) return;
    detached = true;
    if (!session || session.destroyed) return;
    session.clients.delete(ws);
    if (session.clients.size === 0 && !session.destroyed) {
      if (session.timeout > 0) {
        log(`ssh ${session.key}: все клиенты ушли — таймер ${session.timeout} мин`);
        session.idleTimer = setTimeout(
          () => destroySshSession(session, `idle-таймаут ${session.timeout} мин`),
          session.timeout * 60000,
        );
      } else {
        destroySshSession(session, 'последний клиент ушёл, таймаут 0');
      }
    }
  };
  ws.on('close', detach);
  ws.on('error', detach);

  ws.on('message', (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return; // вне протокола — игнорируем
    }
    if (msg.type === 'input' && typeof msg.data === 'string') {
      if (session && session.stream) {
        session.stream.write(msg.data);
      } else if (session) {
        // Сессия есть, но shell ещё открывается — очередь уровня сессии
        if (session.pendingInput.join('').length < 8192) session.pendingInput.push(msg.data);
      } else if (pendingInput.join('').length < 8192) {
        pendingInput.push(msg.data); // до обмена тикета
      }
    } else if (msg.type === 'resize' && session && session.stream) {
      const c = Number(msg.cols) | 0;
      const r = Number(msg.rows) | 0;
      if (c > 0 && r > 0 && c < 1000 && r < 1000) {
        cols = c;
        rows = r;
        try { session.stream.setWindow(rows, cols, 0, 0); } catch {}
      }
    } else if (msg.type === 'init') {
      const c = Number(msg.cols) | 0;
      const r = Number(msg.rows) | 0;
      if (c > 0 && r > 0) { cols = c; rows = r; }
    } else if (msg.type === 'ping') {
      sendJson({ type: 'pong' });
    }
  });

  /** Присоединение ws к живой сессии: реплей буфера + адаптация размера.
   * Работает и для сессии в стадии подключения (stream ещё null) — ввод
   * уйдёт в сессионную очередь и докинется при открытии shell. */
  const attachToSession = (sess) => {
    session = sess;
    if (sess.idleTimer) {
      clearTimeout(sess.idleTimer);
      sess.idleTimer = null;
    }
    sess.clients.add(ws);
    log(`ssh ${sess.key}: клиент …${ticket.slice(-4)} присоединился (клиентов: ${sess.clients.size})`);
    // Реплей накопленного вывода — xterm перерисует экран и скроллбэк
    for (const chunk of sess.buffer) {
      if (ws.readyState === ws.OPEN) ws.send(chunk);
    }
    sendJson({ type: 'status', message: 'Сессия восстановлена' });
    if (sess.stream) {
      // Геометрия нового клиента — адаптируем shell
      try { sess.stream.setWindow(rows, cols, 0, 0); } catch {}
      for (const chunk of pendingInput) sess.stream.write(chunk);
    } else {
      for (const chunk of pendingInput) sess.pendingInput.push(chunk);
    }
    pendingInput = [];
  };

  redeemTicket(ticket).then((creds) => {
    if (detached) return;
    if ((creds.kind || 'ssh') !== 'ssh') {
      fatal('Тикет выдан не для SSH-подключения');
      return;
    }
    const key = sessionKey('ssh', creds);
    const existing = sshSessions.get(key);
    if (existing && !existing.destroyed) {
      // Живая сессия (в т.ч. ещё подключающаяся) — присоединяемся, а не
      // плодим параллельное подключение к тому же хосту
      attachToSession(existing);
      return;
    }

    // Новая сессия
    const timeout = Math.min(Math.max(Number(creds.session_timeout) || 0, 0), 10080);
    const sess = {
      key,
      timeout,
      conn: null,
      stream: null,
      buffer: [],
      bufferBytes: 0,
      pendingInput: [], // ввод всех клиентов до открытия shell
      clients: new Set([ws]),
      idleTimer: null,
      destroyed: false,
    };
    session = sess;
    for (const chunk of pendingInput) sess.pendingInput.push(chunk);
    pendingInput = [];
    sshSessions.set(key, sess);
    log(`ssh ${key}: новая сессия (таймаут ${timeout} мин)`);

    const conn = new Client();
    sess.conn = conn;
    conn.on('ready', () => {
      if (sess.destroyed) return; // добили, пока подключались
      conn.shell(
        { term: 'xterm-256color', cols, rows },
        (err, stream) => {
          if (sess.destroyed) {
            try { if (stream) stream.close(); } catch {}
            return;
          }
          if (err) {
            for (const client of sess.clients) {
              try {
                if (client.readyState === client.OPEN) {
                  client.send(JSON.stringify({ type: 'error', message: `Не удалось открыть shell: ${err.message}` }));
                  client.close();
                }
              } catch {}
            }
            destroySshSession(sess, `shell не открылся: ${err.message}`);
            return;
          }
          sess.stream = stream;
          for (const chunk of sess.pendingInput) stream.write(chunk);
          sess.pendingInput = [];

          stream.on('data', (data) => sshBroadcast(sess, data));
          stream.stderr.on('data', (data) => sshBroadcast(sess, data));
          stream.on('close', () => {
            // Хост закрыл shell — сессии конец в любом случае
            for (const client of sess.clients) {
              try {
                if (client.readyState === client.OPEN) {
                  client.send(JSON.stringify({ type: 'status', message: 'Сессия закрыта удалённым хостом' }));
                }
              } catch {}
            }
            destroySshSession(sess, 'shell закрыт хостом');
          });
        },
      );
    });
    conn.on('error', (err) => {
      for (const client of sess.clients) {
        try {
          if (client.readyState === client.OPEN) {
            client.send(JSON.stringify({ type: 'error', message: sshErrorText(err) }));
            client.close();
          }
        } catch {}
      }
      destroySshSession(sess, `ошибка: ${err.message}`);
    });
    conn.on('close', () => {
      if (!sess.destroyed) {
        for (const client of sess.clients) {
          try {
            if (client.readyState === client.OPEN) {
              client.send(JSON.stringify({ type: 'status', message: 'SSH-соединение закрыто' }));
            }
          } catch {}
        }
        destroySshSession(sess, 'соединение закрыто');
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

/* ============================ RDP (guacd) ============================
 * Протокол Guacamole — текстовый: инструкции вида
 *   len.element,len.element,...;  (len — число Unicode-символов!)
 * Мост выполняет handshake с guacd сам (креды не покидают серверную
 * часть), после ready становится прозрачной трубой ws↔tcp.
 *
 * Персистентность (v1.12.0): сессия = holder-подключение к guacd
 * (первый пользователь, select,rdp — живёт всегда, пока жива сессия)
 * + по одному guacd-пользователю на каждый присоединённый браузер
 * (select,<uuid> — join: guacd сам синхронизирует ему состояние экрана,
 * проверено стендом). Уход браузера — detach его пользователя; уход
 * всех — idle-таймер session_timeout, по нему holder добивается и
 * RDP-сессия на хосте завершается.
 */

/** Кодирование инструкции: элементы → "len.el,len.el;". */
function guacEncode(elements) {
  return elements.map((el) => `${String(el).length}.${String(el)}`).join(',') + ';';
}

/**
 * Парсер инструкций из потока строк. Копит буфер, отдаёт массивы
 * элементов по полным инструкциям; хвост (незавершённое) остаётся
 * в буфере — достаётся remainder() при переходе в raw-режим.
 */
function guacParser(onInstruction) {
  let buffer = '';
  return {
    push(chunk) {
      buffer += chunk;
      // Разбор строго последовательный по длинам: значение элемента
      // может само содержать ',' или ';' — indexOf тут не подходит.
      for (;;) {
        const elements = [];
        let i = 0;
        let complete = false;
        while (i < buffer.length) {
          const dot = buffer.indexOf('.', i);
          if (dot === -1) break; // число длины ещё не доехало
          const len = Number(buffer.slice(i, dot));
          if (!Number.isInteger(len) || len < 0) return; // мусор — ждать бессмысленно
          const start = dot + 1;
          if (buffer.length < start + len + 1) break; // ждём продолжения
          elements.push(buffer.slice(start, start + len));
          const term = buffer[start + len];
          if (term === ';') { complete = true; i = start + len + 1; break; }
          if (term === ',') { i = start + len + 1; continue; }
          return; // повреждённый поток
        }
        if (!complete) return;
        buffer = buffer.slice(i);
        // true из обработчика = «дальше не разбирать»: хвост (даже с полными
        // инструкциями) заберёт remainder — используется при переходе в трубу
        if (elements.length > 0 && onInstruction(elements)) return;
      }
    },
    remainder() {
      const rest = buffer;
      buffer = '';
      return rest;
    },
  };
}

/** Читабельная ошибка guacd по коду статуса. */
function guacdErrorText(message, status) {
  const code = Number(status);
  // Коды — GuacamoleStatus (0x2xx upstream, 0x3xx client)
  const table = {
    512: 'Внутренняя ошибка guacd',
    513: 'guacd перегружен — попробуйте позже',
    514: 'Таймаут подключения к хосту',
    515: 'Ошибка соединения с удалённым хостом',
    519: 'Хост не найден (проверьте имя/DNS)',
    520: 'Хост недоступен (порт 3389 закрыт?)',
    521: 'Конфликт сессии',
    769: 'Ошибка аутентификации: неверный логин или пароль',
    771: 'Хост отклонил подключение — проверьте логин/пароль',
  };
  const known = table[code];
  const base = message && message !== 'undefined' ? String(message) : '';
  if (known) return base ? `${known} (${base})` : known;
  return base ? `Ошибка RDP: ${base}` : `Ошибка RDP (код ${status})`;
}

/** Реестр живых RDP-сессий: key → session. */
const rdpSessions = new Map();

/** Полное уничтожение RDP-сессии: holder + все клиенты. Идемпотентно. */
function destroyRdpSession(session, reason) {
  if (session.destroyed) return;
  session.destroyed = true;
  log(`rdp ${session.key}: уничтожена (${reason})`);
  if (session.idleTimer) clearTimeout(session.idleTimer);
  if (session.keepAlive) clearInterval(session.keepAlive);
  rdpSessions.delete(session.key);
  try { if (session.holderSock) session.holderSock.destroy(); } catch {}
  for (const [, st] of session.clients) {
    try { if (st.sock) st.sock.destroy(); } catch {}
    try {
      if (st.ws.readyState === st.ws.OPEN) {
        st.ws.send(guacEncode(['error', 'Сессия завершена', 0]));
        st.ws.close();
      }
    } catch { /* уже мёртв */ }
  }
  session.clients.clear();
}

/**
 * Handshake одного guacd-пользователя: select(selectArg) → args →
 * size/audio/video/image → connect → ready. selectArg — 'rdp' для
 * создания соединения или uuid для join. Возвращает через callbacks.
 */
function guacdUserHandshake({ selectArg, values, width, height, dpi, onReady, onError, label }) {
  const sock = net.createConnection({ host: GUACD_HOST, port: GUACD_PORT, timeout: 10000 });
  sock.setEncoding('utf8');
  sock.setNoDelay(true);

  let done = false;
  const timer = setTimeout(() => {
    if (!done) {
      onError('Таймаут handshake с guacd');
      try { sock.destroy(); } catch {}
    }
  }, 15000);

  const parser = guacParser((elements) => {
    const opcode = elements[0];
    if (opcode === 'args') {
      // Первый элемент — версия протокола, дальше — имена параметров.
      // ПЕРВЫМ значением в connect эхом идёт версия (guacd проверяет
      // argc == num_args+1 и скипает argv[0]), дальше — значения строго
      // в порядке имён args; неизвестные — пустые. Для join guacd шлёт
      // тот же список — значения игнорируются, но argc важен.
      const version = elements[1] || 'VERSION_1_5_0';
      const names = elements.slice(2);
      sock.write(guacEncode(['size', width, height, dpi]), 'utf8');
      // Форматы воспроизведения: ядра типов БЕЗ параметров — guacd
      // сравнивает их strcmp с «audio/L16»/«audio/L8» (audio.c), а в самих
      // потоках потом указывает rate/channels. Пустой список = «звука нет»,
      // RDPSND-канал воспроизведения даже не поднимается (v1.13.0).
      sock.write(guacEncode(['audio', 'audio/L16', 'audio/L8']), 'utf8');
      sock.write(guacEncode(['video']), 'utf8');
      sock.write(guacEncode(['image', 'image/png', 'image/jpeg', 'image/webp']), 'utf8');
      sock.write(
        guacEncode(['connect', version, ...names.map((n) => values[n] ?? '')]),
        'utf8',
      );
    } else if (opcode === 'ready') {
      clearTimeout(timer);
      done = true;
      const tail = parser.remainder();
      onReady(sock, elements[1], tail);
      return true; // остаток чанка — данные трубы, не разбираем здесь
    } else if (opcode === 'error') {
      clearTimeout(timer);
      onError(guacdErrorText(elements[1], elements[2]));
      try { sock.destroy(); } catch {}
    } else if (opcode === 'disconnect' && !done) {
      clearTimeout(timer);
      onError('guacd разорвал handshake');
      try { sock.destroy(); } catch {}
    }
    // прочее до ready (ping и т.п.) — игнорируем
  });

  sock.on('data', (chunk) => { if (!done) parser.push(chunk); });
  sock.on('error', (err) => {
    if (!done) {
      clearTimeout(timer);
      onError(`guacd недоступен: ${err.message}`);
    }
  });
  sock.on('connect', () => {
    sock.write(guacEncode(['select', selectArg]), 'utf8');
  });
  return sock;
}

/**
 * Создание RDP-сессии: holder — первый пользователь guacd-соединения.
 * Он никогда не привязан к браузеру: дренирует кадры, эхом отвечает на
 * sync, ack-ает blob (pacing guacd), nop-heartbeat против watchdog
 * «User is not responding» (15 с без клиентского трафика).
 */
function createRdpSession(key, creds, geometry, onReady) {
  const timeout = Math.min(Math.max(Number(creds.session_timeout) || 0, 0), 10080);
  const session = {
    key,
    timeout,
    uuid: null,
    holderSock: null,
    clients: new Map(), // ws → per-client state
    waiting: [], // {ws, geometry, tail} — ожидающие готовности uuid
    idleTimer: null,
    keepAlive: null,
    destroyed: false,
    createdAt: Date.now(),
    stats: { holderBytes: 0 },
    values: null, // параметры connect — переиспользуются при join (argc важен guacd)
    // Ретрансляция микрофонных входных потоков через holder (v1.13.0):
    // audio_handler в guacd есть ТОЛЬКО у владельца соединения (user.c),
    // а владелец у нас — holder-заглушка, браузеры — join-юзеры, чьи
    // audio-потоки guacd отклонил бы. Поэтому мост перехватывает у
    // браузера открытие audio-потока, открывает его на holder-сокете
    // под своим индексом и переписывает индексы blob/end/ack в обе
    // стороны. Карта: holderIndex → {ws, clientIndex}; занятые индексы
    // — ключи этой карты (диапазон 0..255, guacd допускает 0..511).
    micByHolder: new Map(),
  };
  rdpSessions.set(key, session);
  log(`rdp ${key}: новая сессия (таймаут ${timeout} мин)`);

  const values = {
    hostname: creds.host,
    port: String(creds.port || 3389),
    username: creds.login || '',
    password: creds.password || '',
    domain: creds.domain || '',
    security: 'any', // guacd сам подберёт NLA/TLS/RDP
    'ignore-cert': 'true',
    // Микрофон клиента → канал AUDIO_INPUT RDP (v1.13.0). ВАЖНО: в guacd
    // 1.5.5 включение входного звука ЛОМАЕТ подключение целиком
    // (GUACAMOLE-1940) — поэтому compose использует guacd 1.6.0, где
    // регрессия исправлена. На Windows-хосте должна быть разрешена
    // переадресация записи звука (политика Remote audio recording).
    'enable-audio-input': 'true',
    // Пересогласование разрешения удалённого рабочего стола при ресайзе/
    // повороте экрана клиента (v1.13.1+). ВАЖНО: без resize-method guacd
    // ставит resize_method=GUAC_RESIZE_NONE и size-инструкции браузера —
    // no-op: после поворота планшета стол оставался «портретной» полосой.
    // Выбран reconnect, а НЕ display-update (v1.13.2): в guacamole/guacd:1.6.0
    // вшит FreeRDP 2.11.7, где gdi_resize() НЕ вызывает EndPaint (это появилось
    // только в FreeRDP 3.8, PR FreeRDP#10488) — подтверждение ресайса от
    // Windows при непрерывном GFX-потоке кадров приходит mid-frame, когда
    // контекст отрисовки открыт, и guacd умирает по GUAC_ASSERT в
    // guac_rdp_gdi_desktop_resize (gdi.c:169) — «ошибка туннеля» у клиента
    // на каждый поворот. В master апстрима та же логика — лечится только
    // сборкой guacd с FreeRDP 3.8+ (форк образа — отдельный проект).
    // reconnect — штатный режим guacd: внутреннее переподключение FreeRDP
    // с новыми width/height, guacamole-пользователи (holder+join) остаются
    // присоединёнными (внешний цикл в guac_rdp_client_thread), Windows-сессия
    // на хосте продолжается — цена 2-4с чёрного экрана на поворот.
    'resize-method': 'reconnect',
    width: String(geometry.width),
    height: String(geometry.height),
    dpi: String(geometry.dpi),
  };
  session.values = values;

  guacdUserHandshake({
    selectArg: 'rdp',
    values,
    ...geometry,
    label: `rdp ${key} holder`,
    onError: (message) => {
      // Ошибка создания — всем ожидающим клиентам fatal
      for (const waiter of session.waiting) {
        try {
          if (waiter.ws.readyState === waiter.ws.OPEN) waiter.ws.send(guacEncode(['error', message, 0]));
          waiter.ws.close();
        } catch {}
      }
      destroyRdpSession(session, `holder handshake: ${message}`);
    },
    onReady: (sock, uuid, tail) => {
      if (session.destroyed) {
        try { sock.destroy(); } catch {}
        return;
      }
      session.holderSock = sock;
      session.uuid = uuid;
      log(`rdp ${key}: holder готов, uuid=${uuid}`);

      // Дренаж: кадры выбрасываем, но поддерживаем протокольную
      // гигиену — sync эхом, blob ack-ом (pacing guacd)
      const drain = guacParser((elements) => {
        const opcode = elements[0];
        if (opcode === 'sync' && !sock.destroyed) {
          sock.write(guacEncode(['sync', elements[1]]), 'utf8');
        } else if (opcode === 'blob' && !sock.destroyed) {
          sock.write(guacEncode(['ack', elements[1], 'OK', 0]), 'utf8');
        } else if (opcode === 'ack') {
          // ack на blob/открытие ретранслируемого микрофонного потока —
          // возвращаем владеющему браузеру с его исходным индексом
          const relay = session.micByHolder.get(Number(elements[1]));
          if (relay && relay.ws.readyState === relay.ws.OPEN) {
            relay.ws.send(guacEncode(['ack', String(relay.clientIndex), elements[2] ?? '', elements[3] ?? 0]));
          }
        }
      });
      sock.removeAllListeners('data');
      sock.on('data', (chunk) => {
        session.stats.holderBytes += chunk.length;
        drain.push(chunk);
      });
      if (tail) drain.push(tail);

      sock.on('error', () => destroyRdpSession(session, 'holder socket error'));
      sock.on('close', () => destroyRdpSession(session, 'holder закрыт guacd'));

      // Watchdog guacd «User is not responding» — nop каждые 5 с
      // (единственная безопасная инструкция, см. заметки v1.11.2)
      session.keepAlive = setInterval(() => {
        if (!session.destroyed && sock && !sock.destroyed) {
          try { sock.write(guacEncode(['nop']), 'utf8'); } catch {}
        }
      }, 5000);

      onReady(session);
    },
  });
  return session;
}

/**
 * Присоединение браузера к живой RDP-сессии: новый guacd-пользователь
 * по join-uuid. guacd сам синхронизирует состояние экрана новичку.
 * Труба ws↔guacd — та же, что была в одиночной архитектуре v1.11.x:
 * парсер границ инструкций в обе стороны + эхо внутренних ping.
 */
function attachRdpClient(session, ws, geometry, ticketTail) {
  const tag = `rdp ${session.key} ws…${ticketTail}`;
  const startedAt = Date.now();
  const st = {
    ws,
    sock: null,
    piping: false,
    pendingClient: [],
    clientParser: null,
    stats: { fromGuacd: 0, instrToWs: 0, ready: false },
  };
  session.clients.set(ws, st);
  if (session.idleTimer) {
    clearTimeout(session.idleTimer);
    session.idleTimer = null;
  }

  const detach = (why) => {
    if (!session.clients.has(ws)) return;
    session.clients.delete(ws);
    // Незакрытые ретранслируемые микрофонные потоки этого браузера —
    // завершить на holder и освободить индексы
    if (st.micStreams) {
      for (const [, holderIndex] of st.micStreams) {
        try {
          if (session.holderSock && !session.holderSock.destroyed) {
            session.holderSock.write(guacEncode(['end', String(holderIndex)]), 'utf8');
          }
        } catch { /* holder уже мёртв */ }
        session.micByHolder.delete(holderIndex);
      }
      st.micStreams.clear();
    }
    try { if (st.sock) st.sock.destroy(); } catch {}
    try { ws.close(); } catch {}
    log(
      `${tag}: detach (${why}) через ${Math.round((Date.now() - startedAt) / 1000)}с`
      + ` (ready=${st.stats.ready ? 'да' : 'нет'}, инструкций в ws=${st.stats.instrToWs},`
      + ` байт от guacd=${st.stats.fromGuacd})`,
    );
    if (session.clients.size === 0 && !session.destroyed) {
      if (session.timeout > 0) {
        log(`rdp ${session.key}: зрителей нет — таймер ${session.timeout} мин`);
        session.idleTimer = setTimeout(
          () => destroyRdpSession(session, `idle-таймаут ${session.timeout} мин`),
          session.timeout * 60000,
        );
      } else {
        destroyRdpSession(session, 'последний клиент ушёл, таймаут 0');
      }
    }
  };

  ws.on('close', () => detach('ws close'));
  ws.on('error', () => detach('ws error'));
  attachZombieWatchdog(ws, tag);

  const fatalWs = (message) => {
    try {
      if (ws.readyState === ws.OPEN) ws.send(guacEncode(['error', message, 0]));
    } catch {}
    detach(message);
  };

  // Входящий поток браузера: внутренние ping-инструкции туннеля эхом
  // сами (в guacd они не уходят — см. заметки v1.11.2), остальное в guacd
  st.clientParser = guacParser((elements) => {
    const opcode = elements[0];
    if (opcode === '') {
      if (elements[1] === 'ping' && elements.length >= 3 && ws.readyState === ws.OPEN) {
        ws.send(guacEncode(['', 'ping', elements[2]]));
      }
      return;
    }
    // Микрофонный входной поток: открытие перехватываем и пересоздаём
    // на holder-сокете (там есть audio_handler — он только у владельца
    // соединения). Остальные входные потоки (clipboard, file) идут в
    // join-сокет как раньше — они per-user и владения не требуют.
    if (opcode === 'audio') {
      const clientIndex = Number(elements[1]);
      const holderUp = session.holderSock && !session.holderSock.destroyed;
      if (Number.isInteger(clientIndex) && holderUp) {
        let holderIndex = null;
        for (let i = 0; i < 256; i++) {
          if (!session.micByHolder.has(i)) { holderIndex = i; break; }
        }
        if (holderIndex === null) {
          // 256 одновременных микрофонных потоков — за гранью реальности,
          // но честно отказываем, чтобы рекордер не ждал ack вечно
          if (ws.readyState === ws.OPEN) {
            ws.send(guacEncode(['ack', String(clientIndex), 'No free relay streams', 512]));
          }
        } else {
          if (!st.micStreams) st.micStreams = new Map();
          st.micStreams.set(clientIndex, holderIndex);
          session.micByHolder.set(holderIndex, { ws, clientIndex });
          session.holderSock.write(guacEncode(['audio', String(holderIndex), elements[2] ?? '']), 'utf8');
        }
        return;
      }
      // holder мёртв/не готов — поток уйдёт в join-сокет, guacd отклонит
      // его сам штатным ack, рекордер на фронте выключится
    }
    if ((opcode === 'blob' || opcode === 'end') && st.micStreams?.has(Number(elements[1]))) {
      const clientIndex = Number(elements[1]);
      const holderIndex = st.micStreams.get(clientIndex);
      if (session.holderSock && !session.holderSock.destroyed) {
        const rewritten = [...elements];
        rewritten[1] = String(holderIndex);
        session.holderSock.write(guacEncode(rewritten), 'utf8');
      }
      if (opcode === 'end') {
        st.micStreams.delete(clientIndex);
        session.micByHolder.delete(holderIndex);
      }
      return;
    }
    if (st.sock && !st.sock.destroyed) {
      st.sock.write(guacEncode(elements), 'utf8');
    }
  });

  // Исходящий поток guacd → браузер. КРИТИЧНО (v1.11.5): каждое
  // ws-сообщение — строго ЦЕЛЫЕ инструкции, без хвостов между
  // сообщениями («Incomplete instruction» иначе)
  const outboundParser = guacParser((elements) => {
    if (ws.readyState === ws.OPEN) {
      st.stats.instrToWs++;
      ws.send(guacEncode(elements));
    }
  });

  // Keep-alive heartbeat в guacd этого пользователя — иначе при
  // простаивающем экране (без мыши) watchdog убьёт пользователя за 15 с
  const userKeepAlive = setInterval(() => {
    if (!st.piping || !st.sock || st.sock.destroyed) return;
    try { st.sock.write(guacEncode(['nop']), 'utf8'); } catch {}
  }, 5000);
  ws.on('close', () => clearInterval(userKeepAlive));

  ws.on('message', (raw) => {
    const text = raw.toString();
    if (st.piping && st.sock) {
      st.clientParser.push(text);
    } else if (st.pendingClient.join('').length < 512 * 1024) {
      st.pendingClient.push(text);
    }
  });

  log(`${tag}: join к uuid=${session.uuid} ${geometry.width}x${geometry.height}@${geometry.dpi}`);
  guacdUserHandshake({
    selectArg: session.uuid,
    values: session.values || {}, // при join значения игнорируются, но argc важен guacd
    ...geometry,
    label: tag,
    onError: (message) => fatalWs(message),
    onReady: (sock, uuid, tail) => {
      // ws мог умереть, пока шёл handshake join
      if (!session.clients.has(ws) || ws.readyState !== ws.OPEN) {
        try { sock.destroy(); } catch {}
        return;
      }
      st.sock = sock;
      st.stats.ready = true;
      log(`${tag}: handshake join за ${Date.now() - startedAt} мс`);
      // UUID туннеля первой инструкцией (внутренний opcode '') — по ней
      // guacamole-common-js переводит туннель в OPEN
      if (uuid) ws.send(guacEncode(['', uuid]));
      ws.send(guacEncode(['ready', uuid || '']));
      if (tail) outboundParser.push(tail);
      st.piping = true;
      for (const chunk of st.pendingClient) st.clientParser.push(chunk);
      st.pendingClient = [];

      sock.removeAllListeners('data');
      sock.on('data', (chunk) => {
        st.stats.fromGuacd += chunk.length;
        outboundParser.push(chunk);
      });
      sock.on('error', () => detach('guacd socket error'));
      sock.on('close', () => detach('guacd socket close'));
    },
  });
}

/** Постановка ws в очередь ожидания готовности holder (со своей геометрией). */
function queueRdpWaiter(session, ws, geometry, tail) {
  const waiter = { ws, geometry, tail };
  session.waiting.push(waiter);
  ws.on('close', () => {
    const i = session.waiting.indexOf(waiter);
    if (i !== -1) session.waiting.splice(i, 1);
  });
}

/** Обработчик /rdp-ws: reattach к живой сессии или создание новой. */
function handleRdpConnection(ws, req) {
  const url = new URL(req.url, 'http://x');
  const ticket = url.searchParams.get('ticket') || '';

  const fatal = (message) => {
    if (ws.readyState === ws.OPEN) ws.send(guacEncode(['error', message, 0]));
    ws.close();
  };

  if (!/^[A-Za-z0-9_-]{20,100}$/.test(ticket)) {
    fatal('Некорректный тикет сессии');
    return;
  }

  // Геометрия экрана — фронт знает размер контейнера заранее и шлёт в query
  const geometry = {
    width: Math.min(Math.max(Number(url.searchParams.get('width')) || 1920, 200), 8192),
    height: Math.min(Math.max(Number(url.searchParams.get('height')) || 1080, 200), 8192),
    dpi: Math.min(Math.max(Number(url.searchParams.get('dpi')) || 96, 48), 480),
  };

  redeemTicket(ticket).then((creds) => {
    // ws мог закрыться, пока шёл обмен тикета, — не создаём сессию впустую
    if (ws.readyState !== ws.OPEN) return;
    if ((creds.kind || 'ssh') !== 'rdp') {
      fatal('Тикет выдан не для RDP-подключения');
      return;
    }
    const key = sessionKey('rdp', creds);
    const tail = ticket.slice(-4);
    const existing = rdpSessions.get(key);

    if (existing && !existing.destroyed) {
      if (existing.uuid) {
        // Сессия жива — мгновенный reattach
        attachRdpClient(existing, ws, geometry, tail);
      } else {
        // Holder ещё в handshake — прикрепимся, когда uuid появится
        queueRdpWaiter(existing, ws, geometry, tail);
      }
      return;
    }

    const session = createRdpSession(key, creds, geometry, (sess) => {
      // Holder готов — присоединяем всех ожидающих (включая инициирующего)
      for (const waiter of sess.waiting.splice(0)) {
        if (waiter.ws.readyState === waiter.ws.OPEN) {
          attachRdpClient(sess, waiter.ws, waiter.geometry, waiter.tail);
        }
      }
      // Все браузеры могли уйти за время handshake — тогда сессия сразу
      // становится беззрительной: таймер или добивка, как при обычном уходе
      if (sess.clients.size === 0 && !sess.destroyed) {
        if (sess.timeout > 0) {
          log(`rdp ${sess.key}: готова без зрителей — таймер ${sess.timeout} мин`);
          sess.idleTimer = setTimeout(
            () => destroyRdpSession(sess, `idle-таймаут ${sess.timeout} мин`),
            sess.timeout * 60000,
          );
        } else {
          destroyRdpSession(sess, 'ни один клиент не дождался готовности');
        }
      }
    });
    queueRdpWaiter(session, ws, geometry, tail);
  }).catch((err) => {
    if (err && err.status === 410) fatal('Тикет сессии истёк или уже использован — переподключитесь');
    else if (err && err.status === 401) fatal('Ошибка авторизации терминального сервиса');
    else fatal(`Не удалось получить параметры подключения: ${err.message}`);
  });
}

wssRdp.on('connection', handleRdpConnection);

server.listen(PORT, () => {
  console.log(`terminal bridge listening on :${PORT}`);
});
