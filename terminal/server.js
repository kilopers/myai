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
const net = require('node:net');
const { WebSocketServer } = require('ws');
const { Client } = require('ssh2');

const PORT = Number(process.env.PORT || 8080);
const API_URL = (process.env.API_URL || 'http://web').replace(/\/$/, '');
const TOKEN = process.env.TERMINAL_INTERNAL_TOKEN || '';
const GUACD_HOST = process.env.GUACD_HOST || 'guacd';
const GUACD_PORT = Number(process.env.GUACD_PORT || 4822);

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
 * клиентского кода. Нет pong за ~3 интервала — terminate: closeAll по
 * событию освобождает upstream.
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

wssSsh.on('connection', (ws, req) => {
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

/* ============================ RDP (guacd) ============================
 * Протокол Guacamole — текстовый: инструкции вида
 *   len.element,len.element,...;  (len — число Unicode-символов!)
 * Мост выполняет handshake с guacd сам (креды не покидают серверную
 * часть), после ready становится прозрачной трубой ws↔tcp.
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

/** Обработчик /rdp-ws: handshake с guacd, затем труба ws↔tcp. */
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
  const width = Math.min(Math.max(Number(url.searchParams.get('width')) || 1920, 200), 8192);
  const height = Math.min(Math.max(Number(url.searchParams.get('height')) || 1080, 200), 8192);
  const dpi = Math.min(Math.max(Number(url.searchParams.get('dpi')) || 96, 48), 480);

  let closed = false;
  let piping = false;
  let guacSocket = null;
  let keepAlive = null;
  let pendingClient = []; // инструкции браузера до готовности трубы

  const tag = `rdp …${ticket.slice(-4)}`;
  const startedAt = Date.now();
  const stats = { fromGuacd: 0, instrToWs: 0, ready: false };
  log(`${tag}: подключение ${width}x${height}@${dpi}`);

  const closeAll = () => {
    if (closed) return;
    closed = true;
    if (keepAlive) clearInterval(keepAlive);
    try { if (guacSocket) guacSocket.destroy(); } catch {}
    try { ws.close(); } catch {}
  };

  ws.on('close', () => {
    log(
      `${tag}: закрыто через ${Math.round((Date.now() - startedAt) / 1000)}с`
      + ` (ready=${stats.ready ? 'да' : 'нет'}, инструкций в ws=${stats.instrToWs},`
      + ` байт от guacd=${stats.fromGuacd})`,
    );
    closeAll();
  });
  ws.on('error', closeAll);

  // Полуоткрытые мобильные соединения: протокольный ping/pong — иначе
  // зомби держат guacd-сессию часами, а браузер ждёт вечно (v1.11.6)
  attachZombieWatchdog(ws, tag);

  // Входящий поток браузера разбираем на инструкции даже в pipe-режиме:
  // внутренние инструкции туннеля (opcode '') — ping-проверка стабильности
  // guacamole-common-js — обрабатываем САМИ эхо-ответом, в guacd они не
  // уходят (так делает штатный Java-прокси: без ответа браузер через
  // ~15 с убивает туннель по receiveTimeout — картинка замирала, v1.11.2).
  // Остальное пересылаем в guacd без изменений.
  const clientParser = guacParser((elements) => {
    const opcode = elements[0];
    if (opcode === '') {
      if (elements[1] === 'ping' && elements.length >= 3 && ws.readyState === ws.OPEN) {
        ws.send(guacEncode(['', 'ping', elements[2]]));
      }
      return; // прочее внутреннее — молча проглатываем
    }
    if (guacSocket && !guacSocket.destroyed) {
      guacSocket.write(guacEncode(elements), 'utf8');
    }
  });

  // Исходящий поток guacd → браузер. КРИТИЧНО: WebSocketTunnel
  // guacamole-common-js НЕ потоковый на уровне сообщений — каждое
  // ws-сообщение разбирается как набор строго ЦЕЛЫХ инструкций без
  // буферизации хвоста; обрезанная инструкция убивает туннель ошибкой
  // «Incomplete instruction» (v1.11.5: реальный Windows-десктоп шлёт
  // blob-кадры по сотни КБ, TCP режет их посередине инструкции — сырые
  // чанки пересылать нельзя). Разбираем поток парсером и отправляем
  // каждую инструкцию отдельным ws-сообщением — как штатный Java-прокси.
  const outboundParser = guacParser((elements) => {
    if (ws.readyState === ws.OPEN) {
      stats.instrToWs++;
      ws.send(guacEncode(elements));
    }
  });

  // Keep-alive heartbeat для watchdog guacd «User is not responding»
  // (15 с без ЛЮБОГО клиентского трафика — user-handshake.c). nop —
  // единственная безопасная инструкция: обработчика нет, игнорируется, но
  // трафик сбрасывает таймаут. sync нельзя — timestamp в будущем это
  // протокольная ошибка (abort соединения, проверено стендом v1.11.2);
  // серверный nop keep-alive для broadcast socket тоже не поддержан
  // (тот же abort). 5 с — с тройным запасом против 15-секундного watchdog.
  keepAlive = setInterval(() => {
    if (closed || !piping || !guacSocket || guacSocket.destroyed) return;
    guacSocket.write(guacEncode(['nop']), 'utf8');
  }, 5000);

  ws.on('message', (raw) => {
    const text = raw.toString();
    if (piping && guacSocket) {
      clientParser.push(text);
    } else if (pendingClient.join('').length < 512 * 1024) {
      pendingClient.push(text);
    }
  });

  redeemTicket(ticket).then((creds) => {
    if (closed) return;
    if ((creds.kind || 'ssh') !== 'rdp') {
      fatal('Тикет выдан не для RDP-подключения');
      return;
    }

    guacSocket = net.createConnection({ host: GUACD_HOST, port: GUACD_PORT, timeout: 10000 });
    guacSocket.setEncoding('utf8');
    guacSocket.setNoDelay(true);

    let handshakeDone = false;
    const handshakeTimer = setTimeout(() => {
      if (!handshakeDone) fatal('Таймаут handshake с guacd');
      closeAll();
    }, 15000);

    const parser = guacParser((elements) => {
      const opcode = elements[0];
      if (opcode === 'args') {
        // Первый элемент — версия протокола, дальше — имена параметров.
        // Отвечаем size/audio/video/image, затем connect: ПЕРВЫМ значением
        // эхом идёт версия (так делает Java-клиент — guacd проверяет
        // argc == num_args+1 и скипает argv[0], см. user-handshake.c),
        // дальше — значения строго в порядке имён из args.
        const version = elements[1] || 'VERSION_1_5_0';
        const names = elements.slice(2);
        const values = {
          hostname: creds.host,
          port: String(creds.port || 3389),
          username: creds.login || '',
          password: creds.password || '',
          domain: creds.domain || '',
          security: 'any', // guacd сам подберёт NLA/TLS/RDP
          'ignore-cert': 'true',
          width: String(width),
          height: String(height),
          dpi: String(dpi),
        };
        guacSocket.write(guacEncode(['size', width, height, dpi]), 'utf8');
        guacSocket.write(guacEncode(['audio']), 'utf8');
        guacSocket.write(guacEncode(['video']), 'utf8');
        guacSocket.write(guacEncode(['image', 'image/png', 'image/jpeg', 'image/webp']), 'utf8');
        guacSocket.write(
          guacEncode(['connect', version, ...names.map((n) => values[n] ?? '')]),
          'utf8',
        );
      } else if (opcode === 'ready') {
        clearTimeout(handshakeTimer);
        handshakeDone = true;
        stats.ready = true;
        log(`${tag}: handshake с guacd за ${Date.now() - startedAt} мс`);
        // Всё, что пришло после ready (первые инструкции экрана) —
        // хвост буфера: НЕ сырым сообщением в ws (может резать инструкцию —
        // «Incomplete instruction»), а через тот же парсер границ.
        const tail = parser.remainder();
        // Первой инструкцией шлём UUID туннеля (внутренний opcode '') —
        // guacamole-common-js переводит туннель в OPEN по первой инструкции
        // и привязывает uuid (так делает штатный Java-прокси).
        if (elements[1]) ws.send(guacEncode(['', elements[1]]));
        // ready-инструкцию браузер ждёт тоже — она часть протокола клиента
        ws.send(guacEncode(elements));
        if (tail) outboundParser.push(tail);
        piping = true;
        // Буфер клиентских сообщений времени handshake — через тот же
        // парсер: перехват внутренних ping, остальное в guacd
        for (const chunk of pendingClient) clientParser.push(chunk);
        pendingClient = [];
        wirePipe();
        return true; // стоп разбору: остаток чанка — уже данные трубы
      } else if (opcode === 'error') {
        clearTimeout(handshakeTimer);
        fatal(guacdErrorText(elements[1], elements[2]));
        closeAll();
      } else if (opcode === 'disconnect' && !handshakeDone) {
        clearTimeout(handshakeTimer);
        fatal('guacd разорвал handshake');
        closeAll();
      }
      // прочее до ready (ping и т.п.) — игнорируем
    });

    function wirePipe() {
      guacSocket.removeAllListeners('data');
      guacSocket.on('data', (chunk) => { stats.fromGuacd += chunk.length; outboundParser.push(chunk); });
    }

    guacSocket.on('data', (chunk) => {
      stats.fromGuacd += chunk.length;
      if (!piping) parser.push(chunk);
    });
    guacSocket.on('error', (err) => {
      if (!handshakeDone) {
        clearTimeout(handshakeTimer);
        fatal(`guacd недоступен: ${err.message}`);
      }
      closeAll();
    });
    guacSocket.on('close', () => {
      if (!closed) {
        if (!handshakeDone) clearTimeout(handshakeTimer);
        closeAll();
      }
    });
    guacSocket.on('connect', () => {
      // select rdp — просим у guacd список параметров протокола
      guacSocket.write(guacEncode(['select', 'rdp']), 'utf8');
    });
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
