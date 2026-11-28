import { invoke } from '@tauri-apps/api/core';
import { getVersion } from '@tauri-apps/api/app';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { listen } from '@tauri-apps/api/event';
import { open } from '@tauri-apps/plugin-dialog';
import { Store } from '@tauri-apps/plugin-store';
import { writeText } from '@tauri-apps/plugin-clipboard-manager';
import { sendNotification, isPermissionGranted, requestPermission } from '@tauri-apps/plugin-notification';
import { enable as enableAutostart, disable as disableAutostart, isEnabled as isAutostartEnabled } from '@tauri-apps/plugin-autostart';

interface Capture {
  png_base64: string;
  width: number;
  height: number;
  scale_factor: number;
}

type Tool = 'arrow' | 'rect' | 'text' | 'blur';

interface Point { x: number; y: number }
interface Rect { x: number; y: number; w: number; h: number }

type Shape =
  | { kind: 'rect'; rect: Rect; color: string }
  | { kind: 'arrow'; from: Point; to: Point; color: string }
  | { kind: 'text'; at: Point; text: string; color: string }
  | { kind: 'blur'; rect: Rect };

const STORE_KEYS = { serverUrl: 'server_url', apiToken: 'api_token' } as const;
const COLORS = ['#ff3b30', '#ffcc00', '#34c759', '#0a84ff', '#1c1c1e'];

// Material Design icons (24px paths)
const ICONS: Record<string, string> = {
  arrow: 'M9 5v2h6.59L4 18.59 5.41 20 17 8.41V15h2V5H9z',
  rect: 'M19 5v14H5V5h14m0-2H5c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h14c1.1 0 2-.9 2-2V5c0-1.1-.9-2-2-2z',
  text: 'M5 4v3h5.5v12h3V7H19V4H5z',
  blur: 'M4 8h4V4H4v4zm6 12h4v-4h-4v4zm-6 0h4v-4H4v4zm0-6h4v-4H4v4zm6 0h4v-4h-4v4zm6-10v4h4V4h-4zm-6 4h4V4h-4v4zm6 6h4v-4h-4v4zm0 6h4v-4h-4v4z',
  undo: 'M12.5 8c-2.65 0-5.05.99-6.9 2.6L2 7v9h9l-3.62-3.62c1.39-1.16 3.16-1.88 5.12-1.88 3.54 0 6.55 2.31 7.6 5.5l2.37-.78C21.08 11.03 17.15 8 12.5 8z',
  send: 'M2.01 21L23 12 2.01 3 2 10l15 2-15 2z',
  copy: 'M16 1H4c-1.1 0-2 .9-2 2v14h2V3h12V1zm3 4H8c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h11c1.1 0 2-.9 2-2V7c0-1.1-.9-2-2-2zm0 16H8V7h11v14z',
  close: 'M19 6.41L17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12 19 6.41z',
};

const svgIcon = (name: string) =>
  `<svg viewBox="0 0 24 24"><path d="${ICONS[name]}"/></svg>`;

const norm = (a: Point, b: Point): Rect => ({
  x: Math.min(a.x, b.x), y: Math.min(a.y, b.y),
  w: Math.abs(a.x - b.x), h: Math.abs(a.y - b.y),
});

function drawArrow(c: CanvasRenderingContext2D, from: Point, to: Point, color: string) {
  // Наконечник крупный и залитый; линия заканчивается у его основания,
  // чтобы не выглядывала из-под углов треугольника.
  const head = 34; // длина наконечника
  const half = 17; // полуширина основания
  const angle = Math.atan2(to.y - from.y, to.x - from.x);
  const dx = Math.cos(angle);
  const dy = Math.sin(angle);
  const px = -dy;
  const py = dx;
  const bx = to.x - dx * head;
  const by = to.y - dy * head;

  c.strokeStyle = color;
  c.fillStyle = color;
  c.lineWidth = 6;
  c.lineCap = 'round';
  c.lineJoin = 'round';
  // Линия чуть заходит в основание треугольника — без просвета и без выступа.
  c.beginPath();
  c.moveTo(from.x, from.y);
  c.lineTo(bx + dx * 3, by + dy * 3);
  c.stroke();
  c.beginPath();
  c.moveTo(to.x, to.y);
  c.lineTo(bx + px * half, by + py * half);
  c.lineTo(bx - px * half, by - py * half);
  c.closePath();
  c.fill();
}

function drawShapes(
  ctx: CanvasRenderingContext2D,
  img: HTMLImageElement,
  shapes: Shape[],
  draft: Shape | null,
) {
  for (const s of [...shapes, ...(draft ? [draft] : [])]) {
    switch (s.kind) {
      case 'rect':
        ctx.strokeStyle = s.color; ctx.lineWidth = 5;
        ctx.strokeRect(s.rect.x, s.rect.y, s.rect.w, s.rect.h);
        break;
      case 'arrow':
        drawArrow(ctx, s.from, s.to, s.color);
        break;
      case 'text':
        ctx.fillStyle = s.color; ctx.font = 'bold 28px system-ui';
        ctx.fillText(s.text, s.at.x, s.at.y);
        break;
      case 'blur': {
        const { x, y, w, h } = s.rect;
        if (w < 2 || h < 2) break;
        const off = document.createElement('canvas');
        const factor = 0.05;
        off.width = Math.max(1, w * factor); off.height = Math.max(1, h * factor);
        const oc = off.getContext('2d')!;
        oc.drawImage(img, x, y, w, h, 0, 0, off.width, off.height);
        ctx.imageSmoothingEnabled = false;
        ctx.drawImage(off, 0, 0, off.width, off.height, x, y, w, h);
        ctx.imageSmoothingEnabled = true;
        break;
      }
    }
  }
}

async function loadImage(capture: Capture): Promise<HTMLImageElement> {
  const img = new Image();
  img.src = `data:image/png;base64,${capture.png_base64}`;
  await img.decode();
  return img;
}

async function uploadPng(base64: string): Promise<string | null> {
  const store = await Store.load('settings.json');
  const serverUrl = await store.get<string>(STORE_KEYS.serverUrl);
  const token = await store.get<string>(STORE_KEYS.apiToken);
  if (!serverUrl || !token) {
    alert('Не настроен сервер или токен. Открой настройки из трея.');
    return null;
  }
  try {
    const url = await invoke<string>('upload_screenshot', {
      serverUrl, token, pngBase64: base64,
    });
    await writeText(url);
    if (!(await isPermissionGranted())) await requestPermission();
    await sendNotification({ title: 'Мой AI ассистент', body: 'Ссылка скопирована в буфер обмена' });
    return url;
  } catch (err) {
    alert(`Ошибка загрузки: ${err}`);
    return null;
  }
}

// KeyboardEvent.code → имя клавиши для global-hotkey (см. parse_key).
function codeToAccel(code: string): string | null {
  if (/^Key[A-Z]$/.test(code)) return code.slice(3).toLowerCase();
  if (/^Digit\d$/.test(code)) return code.slice(5);
  if (/^F\d{1,2}$/.test(code)) return code.toLowerCase();
  if (/^Numpad\d$/.test(code)) return `num${code.slice(6)}`;
  const named: Record<string, string> = {
    Space: 'space', ArrowUp: 'up', ArrowDown: 'down',
    ArrowLeft: 'left', ArrowRight: 'right', Tab: 'tab', Enter: 'enter',
    Escape: 'escape', Backspace: 'backspace', Delete: 'delete',
    Insert: 'insert', Home: 'home', End: 'end',
    PageUp: 'pageup', PageDown: 'pagedown', CapsLock: 'capslock',
    NumLock: 'numlock', PrintScreen: 'printscreen', ScrollLock: 'scrolllock',
    Pause: 'pause', Minus: 'minus', Equal: 'equal',
    BracketLeft: 'bracketleft', BracketRight: 'bracketright',
    Semicolon: 'semicolon', Quote: 'quote', Comma: 'comma',
    Period: 'period', Slash: 'slash', Backslash: 'backslash',
    Backquote: 'backquote', NumpadAdd: 'numadd', NumpadSubtract: 'numsubtract',
    NumpadMultiply: 'nummultiply', NumpadDivide: 'numdivide',
    NumpadDecimal: 'numdecimal', NumpadEnter: 'numenter',
    NumpadEqual: 'numequal',
  };
  return named[code] ?? null;
}

// ---------- settings view ----------
async function initSettings() {
  const view = document.getElementById('settings-view')!;
  view.style.display = 'block';
  const canvas = document.getElementById('canvas')!;
  canvas.style.display = 'none';

  const store = await Store.load('settings.json');
  const urlInput = document.getElementById('server-url') as HTMLInputElement;
  const tokenInput = document.getElementById('api-token') as HTMLInputElement;
  const hotkeyInput = document.getElementById('hotkey') as HTMLInputElement;
  const autostartInput = document.getElementById('autostart') as HTMLInputElement;
  const silentInput = document.getElementById('silent-start') as HTMLInputElement;
  const status = document.getElementById('settings-status')!;
  // Статус — одна строка справа от кнопки «Сохранить» (не меняет
  // высоту окна); длинный текст обрезается, полный — в тултипе.
  const setStatus = (text: string, color = '#7bd88a') => {
    status.textContent = text;
    status.title = text;
    status.style.color = color;
  };

  urlInput.value = (await store.get<string>(STORE_KEYS.serverUrl)) ?? '';
  tokenInput.value = (await store.get<string>(STORE_KEYS.apiToken)) ?? '';
  autostartInput.checked = await isAutostartEnabled();
  silentInput.checked = (await store.get<boolean>('silent_start')) ?? false;

  // --- горячая клавиша захвата: поле ловит нажатую комбинацию ---
  let savedHotkey = (await store.get<string>('hotkey')) ?? 'ctrl+shift+x';
  try {
    // Авторитет — реально зарегистрированный в Rust хоткей.
    savedHotkey = await invoke<string>('get_hotkey');
  } catch { /* команда недоступна — остаётся стор */ }
  hotkeyInput.value = savedHotkey;
  const MODIFIERS = new Set(['Control', 'Shift', 'Alt', 'Meta']);
  hotkeyInput.addEventListener('keydown', (e) => {
    e.preventDefault();
    if (MODIFIERS.has(e.key)) return;
    const key = codeToAccel(e.code);
    if (!key) return;
    const parts: string[] = [];
    if (e.ctrlKey) parts.push('ctrl');
    if (e.shiftKey) parts.push('shift');
    if (e.altKey) parts.push('alt');
    if (e.metaKey) parts.push('cmd');
    // Голая клавиша без модификатора — стреляла бы на каждое нажатие.
    if (parts.length === 0) return;
    parts.push(key);
    hotkeyInput.value = parts.join('+');
  });

  // --- горячая клавиша «открыть в браузере»: тот же ввод комбинации ---
  const browserHotkeyInput = document.getElementById('browser-hotkey') as HTMLInputElement;
  let savedBrowserHotkey = (await store.get<string>('browser_hotkey')) ?? 'ctrl+shift+o';
  try {
    savedBrowserHotkey = await invoke<string>('get_browser_hotkey');
  } catch { /* команда недоступна — остаётся стор */ }
  browserHotkeyInput.value = savedBrowserHotkey;
  browserHotkeyInput.addEventListener('keydown', (e) => {
    e.preventDefault();
    if (MODIFIERS.has(e.key)) return;
    const key = codeToAccel(e.code);
    if (!key) return;
    const parts: string[] = [];
    if (e.ctrlKey) parts.push('ctrl');
    if (e.shiftKey) parts.push('shift');
    if (e.altKey) parts.push('alt');
    if (e.metaKey) parts.push('cmd');
    if (parts.length === 0) return;
    parts.push(key);
    browserHotkeyInput.value = parts.join('+');
  });

  // --- папка синхронизации ---
  const folderInput = document.getElementById('sync-folder') as HTMLInputElement;
  folderInput.value = (await invoke<string | null>('get_sync_folder')) ?? '';
  document.getElementById('pick-folder')!.addEventListener('click', async () => {
    const dir = await open({ directory: true, multiple: false });
    if (typeof dir !== 'string') return;
    try {
      await invoke('set_sync_folder', { path: dir });
      folderInput.value = dir;
    } catch (e) {
      alert(String(e));
    }
  });
  document.getElementById('sync-now')!.addEventListener('click', async () => {
    try {
      const started = await invoke<boolean>('sync_now');
      setStatus(started ? 'Синхронизация запущена' : 'Синхронизация уже идёт', '#8f8f8f');
    } catch (e) {
      setStatus(`Ошибка: ${e}`, '#e5534b');
    }
    setTimeout(() => setStatus(''), 4000);
  });

  // --- хэш корня синхронизируемой папки (для сверки с вебом) ---
  try {
    const h = await invoke<string | null>('sync_root_hash');
    const el = document.getElementById('sync-hash');
    if (el) {
      el.textContent = h
        ? `Хэш корня папки: ${h.slice(0, 16)}…`
        : 'Хэш корня папки: не вычислен';
      if (h) el.title = h;
    }
  } catch { /* sync.db ещё не создана */ }

  // --- версия приложения (блок «О программе») ---
  try {
    const el = document.getElementById('app-version');
    if (el) el.textContent = `Версия: ${await getVersion()}`;
  } catch { /* dev-режим */ }

  // --- живой журнал синхронизации (ring buffer в памяти Rust) ---
  // Пока окно открыто, textarea подсасывает каждую строку события —
  // без обрезки журнал рос бы бесконечно; держим хвост как в Rust.
  const LOG_VIEW_CAP = 500;
  const logEl = document.getElementById('sync-log') as HTMLTextAreaElement;
  const appendLog = (line: string) => {
    logEl.value += (logEl.value ? '\n' : '') + line;
    const lines = logEl.value.split('\n');
    if (lines.length > LOG_VIEW_CAP) {
      logEl.value = lines.slice(-LOG_VIEW_CAP).join('\n');
    }
    logEl.scrollTop = logEl.scrollHeight;
  };
  for (const line of await invoke<string[]>('sync_log_tail')) appendLog(line);
  await listen<string>('sync-log', (e) => appendLog(e.payload));

  // --- пин sync-папки в панели Проводника/Finder (win/mac) ---
  try {
    const os = await invoke<string>('os_name');
    if (os === 'windows' || os === 'macos') {
      const pinBlock = document.getElementById('sidebar-pin')!;
      const pinCheck = document.getElementById('sidebar-pin-check') as HTMLInputElement;
      const pinLabel = document.getElementById('sidebar-pin-label')!;
      const pinHint = document.getElementById('sidebar-pin-hint')!;
      pinBlock.style.display = 'block';
      pinLabel.textContent = os === 'windows'
        ? 'Папка в левой панели Проводника'
        : 'Папка в боковой панели Finder (Избранное)';
      pinHint.textContent = os === 'windows'
        ? 'Пункт «Мой AI ассистент» появится в новых окнах Проводника.'
        : 'Папка появится в «Избранном» сразу или после перезапуска Finder.';
      pinCheck.checked = await invoke<boolean>('sidebar_pin_state');
      pinCheck.addEventListener('change', async () => {
        try {
          await invoke('sidebar_set_pinned', { pin: pinCheck.checked });
          setStatus(pinCheck.checked ? 'Папка закреплена в панели' : 'Папка откреплена', '#7bd88a');
        } catch (e) {
          pinCheck.checked = !pinCheck.checked;
          setStatus(`Не вышло: ${e}`, '#e5534b');
        }
        setTimeout(() => setStatus(''), 5000);
      });
    }
  } catch { /* команды недоступны */ }

  // --- macOS: подсказка про разрешения ---
  try {
    if ((await invoke<string>('os_name')) === 'macos') {
      document.getElementById('macos-perms')!.style.display = 'block';
      document.getElementById('open-privacy')!.addEventListener('click', (e) => {
        e.preventDefault();
        void invoke('open_privacy_settings');
      });
    }
  } catch { /* os_name недоступен */ }

  document.getElementById('save-settings')!.addEventListener('click', async () => {
    await store.set(STORE_KEYS.serverUrl, urlInput.value.trim().replace(/\/+$/, ''));
    await store.set(STORE_KEYS.apiToken, tokenInput.value.trim());
    await store.set('silent_start', silentInput.checked);
    await store.save();
    try {
      if (autostartInput.checked) await enableAutostart();
      else await disableAutostart();
    } catch (e) {
      setStatus(`Настройки сохранены, автозапуск: ${e}`, '#e5534b');
      return;
    }
    // Хоткей применяем через Rust — регистрация глобального shortcut.
    const newHotkey = hotkeyInput.value.trim();
    if (newHotkey !== savedHotkey) {
      try {
        await invoke('set_hotkey', { accel: newHotkey });
        await store.set('hotkey', newHotkey);
        await store.save();
        savedHotkey = newHotkey;
      } catch (e) {
        setStatus(`Хоткей не применён: ${e}`, '#e5534b');
        hotkeyInput.value = savedHotkey;
        setTimeout(() => setStatus(''), 6000);
        return;
      }
    }
    // Хоткей «открыть в браузере» — тоже через Rust.
    const newBrowserHotkey = browserHotkeyInput.value.trim();
    if (newBrowserHotkey !== savedBrowserHotkey) {
      try {
        await invoke('set_browser_hotkey', { accel: newBrowserHotkey });
        await store.set('browser_hotkey', newBrowserHotkey);
        await store.save();
        savedBrowserHotkey = newBrowserHotkey;
      } catch (e) {
        setStatus(`Хоткей не применён: ${e}`, '#e5534b');
        browserHotkeyInput.value = savedBrowserHotkey;
        setTimeout(() => setStatus(''), 6000);
        return;
      }
    }
    // Сразу показываем состояние подключения: токен проверяем
    // через /api/auth/me — невалидный токен ≠ «подключено».
    setStatus('Сохранено. Проверяю соединение…', '#8f8f8f');
    try {
      const host = urlInput.value.trim().replace(/\/+$/, '');
      const meResp = await fetch(`${host}/api/auth/me`, {
        headers: { Authorization: `Bearer ${tokenInput.value.trim()}` },
      });
      if (!meResp.ok) {
        setStatus('Сохранено. ● Токен не принят сервером', '#e5534b');
        setTimeout(() => setStatus(''), 6000);
        return;
      }
      const cfg = await fetch(`${host}/api/ws-config`).then((r) => r.json());
      const wsScheme = host.startsWith('https') ? 'wss' : 'ws';
      const wsHost = host.replace(/^https?:\/\//, '');
      const ws = new WebSocket(`${wsScheme}://${wsHost}/app/${cfg.key}?protocol=7&client=desktop&version=1.0`);
      const done = new Promise<boolean>((res) => {
        ws.onopen = () => res(true);
        ws.onerror = () => res(false);
        setTimeout(() => res(false), 5000);
      });
      const ok = await done;
      ws.close();
      setStatus(ok ? 'Сохранено. ● Подключено' : 'Сохранено. ● Нет соединения', ok ? '#7bd88a' : '#e5534b');
    } catch {
      setStatus('Сохранено. ● Нет соединения', '#e5534b');
    }
    setTimeout(() => setStatus(''), 4000);
  });
}

// ---------- overlay: только выделение области ----------
async function initOverlay() {
  const win = getCurrentWindow();
  const canvas = document.getElementById('canvas') as HTMLCanvasElement;
  const ctx = canvas.getContext('2d')!;

  const monIndex = Number(win.label.split('-')[1] ?? 0);
  const capture = await invoke<Capture | null>('take_capture', { index: monIndex });
  if (!capture) {
    await win.hide();
    return;
  }
  const img = await loadImage(capture);

  // Canvas в физических пикселях, растянут на всё окно-оверлей.
  canvas.width = img.width;
  canvas.height = img.height;
  canvas.style.width = '100vw';
  canvas.style.height = '100vh';

  let dragStart: Point | null = null;
  let selection: Rect | null = null;
  let sent = false;

  const toImageCoords = (e: MouseEvent): Point => {
    const r = canvas.getBoundingClientRect();
    return {
      x: (e.clientX - r.left) * (canvas.width / r.width),
      y: (e.clientY - r.top) * (canvas.height / r.height),
    };
  };

  function render() {
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(img, 0, 0);

    // Затемнение за пределами выделения
    ctx.fillStyle = 'rgba(0,0,0,.45)';
    if (selection) {
      const { x, y, w, h } = selection;
      ctx.fillRect(0, 0, canvas.width, y);
      ctx.fillRect(0, y + h, canvas.width, canvas.height - y - h);
      ctx.fillRect(0, y, x, h);
      ctx.fillRect(x + w, y, canvas.width - x - w, h);
      ctx.strokeStyle = '#1a73e8'; ctx.lineWidth = 2;
      ctx.strokeRect(x, y, w, h);

      // Подпись размера под выделением
      const label = `${Math.round(w)}×${Math.round(h)}`;
      ctx.font = 'bold 18px system-ui';
      const tw = ctx.measureText(label).width + 16;
      const lx = Math.min(x + w - tw, canvas.width - tw - 4);
      const ly = Math.min(y + h + 6, canvas.height - 32);
      ctx.fillStyle = '#1a73e8';
      ctx.beginPath();
      ctx.roundRect(lx, ly, tw, 26, 6);
      ctx.fill();
      ctx.fillStyle = '#fff';
      ctx.fillText(label, lx + 8, ly + 19);
    } else {
      ctx.fillRect(0, 0, canvas.width, canvas.height);
    }
  }

  canvas.addEventListener('mousedown', (e) => {
    dragStart = toImageCoords(e);
    selection = null;
  });

  canvas.addEventListener('mousemove', (e) => {
    if (!dragStart || sent) return;
    selection = norm(dragStart, toImageCoords(e));
    render();
  });

  canvas.addEventListener('mouseup', async () => {
    if (!dragStart || sent) return;
    dragStart = null;
    if (!selection || selection.w <= 4 || selection.h <= 4) {
      selection = null;
      render();
      return;
    }
    sent = true;

    // Кроп выделенной области → окно редактора, экран «размораживается».
    const out = document.createElement('canvas');
    out.width = Math.round(selection.w);
    out.height = Math.round(selection.h);
    out.getContext('2d')!.drawImage(
      img,
      selection.x, selection.y, selection.w, selection.h,
      0, 0, out.width, out.height,
    );
    const base64 = out.toDataURL('image/png').split(',')[1];
    await invoke('open_editor', {
      pngBase64: base64,
      width: out.width,
      height: out.height,
    });
  });

  window.addEventListener('keydown', async (e) => {
    if (e.key === 'Escape') await invoke('close_overlays');
  });

  render();
}

// ---------- editor window: аннотации + отправка ----------
async function initEditor() {
  // Тёмная «сцена»: маленький кроп плавает по центру на чёрном фоне,
  // тулбар фиксирован сверху.
  document.documentElement.style.background = '#111114';
  document.body.style.background = '#111114';
  document.body.style.overflow = 'auto';
  document.body.style.display = 'flex';
  document.body.style.alignItems = 'center';
  document.body.style.justifyContent = 'center';
  document.body.style.minHeight = '100vh';
  document.body.style.boxSizing = 'border-box';
  document.body.style.padding = '60px 12px 12px';

  const toolbar = document.getElementById('toolbar')!;
  const canvas = document.getElementById('canvas') as HTMLCanvasElement;
  const ctx = canvas.getContext('2d')!;

  const capture = await invoke<Capture | null>('take_edit');
  if (!capture) {
    await invoke('hide_editor');
    return;
  }
  const img = await loadImage(capture);

  canvas.width = img.width;
  canvas.height = img.height;
  // Картинка в натуральном размере; уменьшаем только если не влезает
  // (24px — боковые поля, 84px — тулбар + нижнее поле). Апскейла нет:
  // маленькая область остаётся чёткой на тёмном фоне.
  const fit = Math.min(
    1,
    (window.innerWidth - 24) / img.width,
    (window.innerHeight - 84) / img.height,
  );
  canvas.style.width = `${Math.max(1, Math.round(img.width * fit))}px`;
  canvas.style.height = `${Math.max(1, Math.round(img.height * fit))}px`;
  canvas.style.display = 'block';
  canvas.style.margin = '0 auto';
  canvas.style.boxShadow = '0 1px 4px rgba(0,0,0,.5)';
  canvas.style.background = '#fff';

  let tool: Tool = 'arrow'; // по умолчанию — стрелка
  let color = COLORS[0];
  const shapes: Shape[] = [];
  let draft: Shape | null = null;
  let dragStart: Point | null = null;
  let textInput: HTMLInputElement | null = null;

  const toImageCoords = (e: MouseEvent): Point => {
    const r = canvas.getBoundingClientRect();
    return {
      x: (e.clientX - r.left) * (canvas.width / r.width),
      y: (e.clientY - r.top) * (canvas.height / r.height),
    };
  };

  function render() {
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(img, 0, 0);
    drawShapes(ctx, img, shapes, draft);
  }

  const tools: { id: string; icon: string; title: string; cls?: string; text?: string }[] = [
    { id: 'arrow', icon: 'arrow', title: 'Стрелка' },
    { id: 'rect', icon: 'rect', title: 'Рамка' },
    { id: 'text', icon: 'text', title: 'Текст' },
    { id: 'blur', icon: 'blur', title: 'Блюр' },
    { id: 'undo', icon: 'undo', title: 'Отменить (Ctrl+Z)' },
    { id: 'colors', icon: '', title: '' },
    { id: 'sep', icon: '', title: '' },
    { id: 'upload', icon: 'send', title: 'Загрузить и скопировать ссылку', cls: 'primary', text: 'Получить ссылку' },
    { id: 'copy', icon: 'copy', title: 'Скопировать картинку в буфер', text: 'Копировать' },
    { id: 'spacer', icon: '', title: '' },
    { id: 'close', icon: 'close', title: 'Закрыть (Esc)' },
  ];

  toolbar.innerHTML = '';
  for (const t of tools) {
    if (t.id === 'colors') {
      for (const c of COLORS) {
        const sw = document.createElement('button');
        sw.className = 'swatch';
        sw.style.background = c;
        sw.dataset.color = c;
        sw.title = 'Цвет';
        sw.addEventListener('click', () => {
          color = c;
          markSwatches();
        });
        toolbar.appendChild(sw);
      }
      continue;
    }
    if (t.id === 'sep' || t.id === 'spacer') {
      const el = document.createElement('div');
      el.className = t.id;
      toolbar.appendChild(el);
      continue;
    }
    const b = document.createElement('button');
    b.innerHTML = svgIcon(t.icon) + (t.text ? `<span>${t.text}</span>` : '');
    b.title = t.title;
    if (t.cls) b.className = t.cls;
    b.addEventListener('click', () => onToolClick(t.id));
    toolbar.appendChild(b);
  }
  toolbar.style.display = 'flex';
  toolbar.addEventListener('mousedown', (e) => {
    if ((e.target as HTMLElement).closest('button, input')) return;
    void getCurrentWindow().startDragging();
  });

  function markSwatches() {
    toolbar.querySelectorAll<HTMLButtonElement>('.swatch').forEach((el) => {
      el.classList.toggle('active', el.dataset.color === color);
    });
  }

  function closeTextInput() {
    textInput?.remove();
    textInput = null;
  }

  function openTextInput(p: Point) {
    closeTextInput();
    const r = canvas.getBoundingClientRect();
    const sx = r.width / canvas.width;
    const sy = r.height / canvas.height;
    const input = document.createElement('input');
    input.id = 'text-input';
    input.placeholder = 'Введите текст';
    input.style.left = `${r.left + p.x * sx}px`;
    input.style.top = `${r.top + p.y * sy - 20}px`;
    document.body.appendChild(input);
    textInput = input;
    input.focus();
    const commit = () => {
      const t = input.value.trim();
      if (t) {
        shapes.push({ kind: 'text', at: p, text: t, color });
        render();
      }
      closeTextInput();
    };
    input.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Enter') commit();
      if (e.key === 'Escape') closeTextInput();
    });
    input.addEventListener('blur', commit);
  }

  function markActive() {
    [...toolbar.children].forEach((el, i) => {
      el.classList.toggle('active', tools[i]?.id === tool);
    });
  }

  async function onToolClick(id: string) {
    if (id === 'undo') { shapes.pop(); render(); return; }
    if (id === 'close') { await invoke('hide_editor'); return; }
    if (id === 'upload') { await doUpload(); return; }
    if (id === 'copy') { await doCopy(); return; }
    tool = id as Tool;
    markActive();
  }

  canvas.addEventListener('mousedown', (e) => {
    // Без preventDefault mousedown на нефокусируемом canvas забирает фокус
    // у только что созданного поля ввода → срабатывает blur-коммит и поле
    // удаляется раньше первой буквы. На macOS/Windows поведение одинаково.
    e.preventDefault();
    const p = toImageCoords(e);
    if (tool === 'text') {
      openTextInput(p);
      return;
    }
    closeTextInput();
    dragStart = p;
  });

  canvas.addEventListener('mousemove', (e) => {
    if (!dragStart) return;
    const p = toImageCoords(e);
    if (tool === 'rect') {
      draft = { kind: 'rect', rect: norm(dragStart, p), color };
    } else if (tool === 'blur') {
      draft = { kind: 'blur', rect: norm(dragStart, p) };
    } else if (tool === 'arrow') {
      draft = { kind: 'arrow', from: dragStart, to: p, color };
    }
    render();
  });

  canvas.addEventListener('mouseup', () => {
    if (!dragStart) return;
    dragStart = null;
    if (draft) {
      shapes.push(draft);
      draft = null;
    }
    render();
  });

  window.addEventListener('keydown', async (e) => {
    if (e.key === 'Escape') await invoke('hide_editor');
    if (e.ctrlKey && e.key === 'z') { shapes.pop(); render(); }
  });

  async function doCopy() {
    render();
    const base64 = canvas.toDataURL('image/png').split(',')[1];
    try {
      await invoke('copy_screenshot', { pngBase64: base64 });
      if (!(await isPermissionGranted())) await requestPermission();
      await sendNotification({ title: 'Мой AI ассистент', body: 'Картинка скопирована в буфер обмена' });
      await invoke('hide_editor');
    } catch (err) {
      alert(`Ошибка копирования: ${err}`);
    }
  }

  async function doUpload() {
    render();
    const base64 = canvas.toDataURL('image/png').split(',')[1];
    const url = await uploadPng(base64);
    if (url) await invoke('hide_editor');
  }

  markActive();
  markSwatches();
  render();
  await invoke('editor_ready');
}

// ---------- about view ----------
async function initAbout() {
  const view = document.getElementById('about-view')!;
  view.style.display = 'block';
  document.getElementById('canvas')!.style.display = 'none';
  try {
    document.getElementById('about-version')!.textContent =
      `Версия ${await getVersion()}`;
  } catch { /* dev-режим */ }
}

// ---------- entry ----------
// ---------- «Мои приложения»: менеджер кубиков ----------
interface AppDef {
  id: string; name: string; layout: string; urls: string[]; hotkey: string;
  width?: number; height?: number; x?: number; y?: number;
  // Изолированные сессии: у каждой панели свой профиль куки/логин.
  separateSessions?: boolean;
}

// Доли окна (x, y, w, h) — должны совпадать с layout_rects в apps.rs.
const LAYOUT_RECTS: Record<string, [number, number, number, number][]> = {
  one: [[0, 0, 1, 1]],
  two: [[0, 0, 0.5, 1], [0.5, 0, 0.5, 1]],
  twoPlusOne: [[0, 0, 0.5, 0.5], [0.5, 0, 0.5, 0.5], [0, 0.5, 1, 0.5]],
  grid: [[0, 0, 0.5, 0.5], [0.5, 0, 0.5, 0.5], [0, 0.5, 0.5, 0.5], [0.5, 0.5, 0.5, 0.5]],
};
const LAYOUT_NAMES: Record<string, string> = {
  one: '1 экран', two: '2 рядом', twoPlusOne: '2 + 1', grid: '2 × 2',
};

function layoutPreview(layout: string): HTMLElement {
  const box = document.createElement('div');
  box.className = 'app-preview';
  for (const [x, y, w, h] of LAYOUT_RECTS[layout] ?? LAYOUT_RECTS.one) {
    const p = document.createElement('div');
    p.className = 'pane';
    p.style.left = `${x * 100}%`;
    p.style.top = `${y * 100}%`;
    p.style.width = `${w * 100}%`;
    p.style.height = `${h * 100}%`;
    box.appendChild(p);
  }
  return box;
}

async function initApps() {
  const view = document.getElementById('apps-view')!;
  view.style.display = 'block';
  // Без этого пустой <canvas> (300×150) висит сверху и даёт «разрыв».
  document.getElementById('canvas')!.style.display = 'none';
  const grid = document.getElementById('apps-grid')!;
  const edit = document.getElementById('app-edit')!;
  const editStatus = document.getElementById('app-edit-status')!;
  const nameInput = document.getElementById('app-name') as HTMLInputElement;
  const hotkeyInput = document.getElementById('app-hotkey-input') as HTMLInputElement;
  const urlsBox = document.getElementById('app-urls')!;
  const layoutOpts = document.getElementById('layout-opts')!;
  const sessInput = document.getElementById('app-sep-sessions') as HTMLInputElement;

  let current: AppDef | null = null;
  let layout = 'one';

  const renderLayoutOpts = () => {
    layoutOpts.innerHTML = '';
    for (const key of Object.keys(LAYOUT_NAMES)) {
      const opt = document.createElement('div');
      opt.className = `layout-opt${key === layout ? ' active' : ''}`;
      opt.appendChild(layoutPreview(key));
      const t = document.createElement('div');
      t.textContent = LAYOUT_NAMES[key];
      opt.appendChild(t);
      opt.onclick = () => {
        layout = key;
        renderLayoutOpts();
        renderUrls();
      };
      layoutOpts.appendChild(opt);
    }
  };

  const renderUrls = () => {
    const n = LAYOUT_RECTS[layout].length;
    while ((current?.urls.length ?? 0) < n) current?.urls.push('');
    if (current && current.urls.length > n) current.urls = current.urls.slice(0, n);
    urlsBox.innerHTML = '<label style="display:block;margin-top:12px;font-size:12px;color:#aaa;text-transform:uppercase">Ссылки — по панели, сверху-вниз, слева-направо. Для терминала — term: или term:&lt;команда&gt;</label>';
    for (let i = 0; i < n; i++) {
      const inp = document.createElement('input');
      inp.placeholder = `https://… — панель ${i + 1}`;
      inp.value = current?.urls[i] ?? '';
      inp.oninput = () => { if (current) current.urls[i] = inp.value; };
      urlsBox.appendChild(inp);
    }
  };

  const openEditor = (def: AppDef) => {
    current = def;
    layout = LAYOUT_RECTS[def.layout] ? def.layout : 'one';
    nameInput.value = def.name;
    hotkeyInput.value = def.hotkey;
    sessInput.checked = !!def.separateSessions;
    renderLayoutOpts();
    renderUrls();
    edit.style.display = 'block';
    grid.style.display = 'none';
    editStatus.textContent = '';
  };

  const closeEditor = () => {
    current = null;
    edit.style.display = 'none';
    grid.style.display = 'grid';
  };

  hotkeyInput.addEventListener('keydown', (e) => {
    e.preventDefault();
    const MODS = new Set(['Control', 'Shift', 'Alt', 'Meta']);
    if (MODS.has(e.key)) return;
    const key = codeToAccel(e.code);
    if (!key) return;
    const parts: string[] = [];
    if (e.ctrlKey) parts.push('ctrl');
    if (e.shiftKey) parts.push('shift');
    if (e.altKey) parts.push('alt');
    if (e.metaKey) parts.push('cmd');
    if (parts.length === 0) return;
    parts.push(key);
    hotkeyInput.value = parts.join('+');
  });

  document.getElementById('app-save')!.onclick = async () => {
    if (!current) return;
    const def: AppDef = {
      ...current,
      name: nameInput.value.trim() || 'Приложение',
      layout,
      hotkey: hotkeyInput.value.trim(),
      separateSessions: sessInput.checked,
    };
    try {
      await invoke('apps_save', { def });
      editStatus.style.color = '#7bd88a';
      editStatus.textContent = 'Сохранено';
      closeEditor();
      await render();
    } catch (e) {
      editStatus.style.color = '#e5534b';
      editStatus.textContent = String(e);
    }
  };
  document.getElementById('app-delete')!.onclick = async () => {
    if (!current) return;
    await invoke('apps_delete', { id: current.id });
    closeEditor();
    await render();
  };
  document.getElementById('app-cancel')!.onclick = closeEditor;

  const render = async () => {
    const apps = await invoke<AppDef[]>('apps_list');
    grid.innerHTML = '';
    // Первый кубик — «+», создаёт приложение по умолчанию.
    const add = document.createElement('div');
    add.className = 'app-tile add';
    add.textContent = '+';
    add.title = 'Добавить приложение';
    add.onclick = () => {
      openEditor({
        id: crypto.randomUUID(),
        name: `Приложение ${apps.length + 1}`,
        layout: 'one',
        urls: [''],
        hotkey: '',
      });
    };
    grid.appendChild(add);
    for (const a of apps) {
      const tile = document.createElement('div');
      tile.className = 'app-tile';
      tile.appendChild(layoutPreview(a.layout));
      const name = document.createElement('div');
      name.className = 'app-name';
      name.textContent = a.name;
      tile.appendChild(name);
      if (a.hotkey) {
        const hk = document.createElement('div');
        hk.className = 'app-hotkey';
        hk.textContent = a.hotkey;
        tile.appendChild(hk);
      }
      tile.onclick = () => openEditor(a);
      grid.appendChild(tile);
    }
  };
  await render();
}

// ---------- term:-панель — интерактивный терминал (xterm.js + PTY) ----------
// Rust держит PTY (portable-pty): вывод стримится сырыми кусками
// событием `term-out-{label}`, ввод уходит в app_term_write,
// размер — app_term_resize. Пустой term: — шелл по умолчанию,
// `term:<cmd>` — команда; ↻ перезапускает.
async function initTerm() {
  const { getCurrentWebview } = await import('@tauri-apps/api/webview');
  const m = /^app-(.+)-(\d+)$/.exec(getCurrentWebview().label);
  if (!m) return;
  const appId = m[1];
  const index = Number(m[2]);
  document.getElementById('canvas')!.style.display = 'none';

  const [{ Terminal }, { FitAddon }] = await Promise.all([
    import('@xterm/xterm'),
    import('@xterm/addon-fit'),
    import('@xterm/xterm/css/xterm.css'),
  ]);

  const body = document.body;
  body.style.cssText = 'margin:0;background:#0c0c10;overflow:hidden';
  const holder = document.createElement('div');
  holder.style.cssText = 'position:fixed;inset:0;padding:6px 4px 4px 8px;box-sizing:border-box';
  body.appendChild(holder);

  const term = new Terminal({
    fontFamily: 'ui-monospace,Menlo,Consolas,monospace',
    fontSize: 13,
    cursorBlink: true,
    scrollback: 5000,
    theme: { background: '#0c0c10' },
  });
  const fit = new FitAddon();
  term.loadAddon(fit);
  term.open(holder);

  const rerun = document.createElement('button');
  rerun.textContent = '↻';
  rerun.title = 'Перезапустить';
  rerun.style.cssText =
    'position:fixed;top:8px;right:8px;z-index:10;width:34px;height:34px;border-radius:50%;' +
    'border:1px solid #3a3a44;background:rgba(24,24,30,.85);color:#c8e0a8;font-size:17px;cursor:pointer';
  body.appendChild(rerun);

  const resize = () => {
    fit.fit();
    void invoke('app_term_resize', { id: appId, index, cols: term.cols, rows: term.rows });
  };
  new ResizeObserver(resize).observe(holder);
  window.addEventListener('resize', resize);

  term.onData((d) => {
    void invoke('app_term_write', { id: appId, index, data: d });
  });

  const run = async () => {
    try {
      await invoke('app_term_run', { id: appId, index });
      term.reset();
      resize();
    } catch (e) {
      term.writeln(`Ошибка: ${e}`);
    }
  };
  rerun.addEventListener('click', run);

  await listen<string>(`term-out-${getCurrentWebview().label}`, (e) => {
    term.write(e.payload);
  });
  await run();
}

// ---------- полоса-разделитель панелей окна «Мои приложения» ----------
// Тонкое дочернее вебвью (6px) поверх стыка панелей: pointer-события
// уходят в Rust, который двигает splits и перестраивает панели.
async function initDivider() {
  const { getCurrentWebview } = await import('@tauri-apps/api/webview');
  const m = /^app-(.+)-div-(\d+)$/.exec(getCurrentWebview().label);
  if (!m) return;
  const appId = m[1];
  const index = Number(m[2]);
  const vertical = index === 0;
  // <canvas> из общего index.html перекрыл бы полосу и её курсор.
  document.getElementById('canvas')!.style.display = 'none';

  const body = document.body;
  body.style.cssText = `margin:0;background:#15151a;cursor:${vertical ? 'col-resize' : 'row-resize'};overflow:hidden`;
  const line = document.createElement('div');
  line.style.cssText = vertical
    ? 'position:fixed;left:2px;top:0;bottom:0;width:2px;background:rgba(255,255,255,.16)'
    : 'position:fixed;top:2px;left:0;right:0;height:2px;background:rgba(255,255,255,.16)';
  body.appendChild(line);

  body.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    const move = (ev: PointerEvent) => {
      void invoke('app_divider_move', {
        id: appId,
        index,
        client: vertical ? ev.clientX : ev.clientY,
      });
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      void invoke('app_divider_done', { id: appId });
    };
    // capture — события идут и когда курсор вне 6px-полосы.
    body.setPointerCapture(e.pointerId);
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up, { once: true });
  });
}

if (location.hash === '#settings' || location.search.includes('view=settings')) {
  initSettings();
} else if (location.hash === '#editor') {
  initEditor();
} else if (location.hash === '#about') {
  void initAbout();
} else if (location.hash === '#apps') {
  void initApps();
} else if (location.hash === '#term') {
  void initTerm();
} else if (location.hash === '#divider') {
  void initDivider();
} else if (location.hash === '#blank') {
  // Пустая страница — холст под дочерние вебвью окон «Мои приложения».
} else {
  initOverlay();
}
