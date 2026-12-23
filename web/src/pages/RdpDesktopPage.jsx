import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Box,
  Button,
  Chip,
  DialogActions,
  DialogContent,
  DialogTitle,
  IconButton,
  Link,
  TextField,
  Tooltip,
  Typography,
} from '@mui/material';
import RefreshIcon from '@mui/icons-material/Refresh';
import ContentPasteIcon from '@mui/icons-material/ContentPaste';
import FullscreenIcon from '@mui/icons-material/Fullscreen';
import FullscreenExitIcon from '@mui/icons-material/FullscreenExit';
import MicIcon from '@mui/icons-material/Mic';
import MicOffIcon from '@mui/icons-material/MicOff';
import { Link as RouterLink, useNavigate, useParams } from 'react-router-dom';
import Guacamole from 'guacamole-common-js';
import client from '../api/client';
import AppDialog from '../components/AppDialog';
import PageHeader from '../components/PageHeader';
import useFullscreen from '../hooks/useFullscreen';

/**
 * Браузерный RDP-рабочий стол (v1.11.0): guacamole-common-js ↔ ws
 * /rdp-ws ↔ terminal-мост ↔ guacd ↔ Windows-хост. Креды в браузер не
 * приходят — только одноразовый тикет; если у подключения нет
 * сохранённого пароля — спрашиваем модалкой, он живёт только в тикете.
 */
export default function RdpDesktopPage() {
  const { id } = useParams();
  const navigate = useNavigate();
  const boxRef = useRef(null);
  const rootRef = useRef(null);
  const clientRef = useRef(null);
  // Полноэкранный режим «как у видео» (v1.11.9): весь контейнер страницы
  // уходит в fullscreen — шапка с контролами остаётся, рабочий стол
  // занимает весь экран; пересчёт масштаба/разрешения — через
  // ResizeObserver ниже, он срабатывает и на вход/выход из fullscreen
  const { supported: fsSupported, isFullscreen, toggle: toggleFullscreen } = useFullscreen(rootRef);
  // Микрофон → удалённый хост (v1.13.0): канал AUDIO_INPUT RDP.
  // micWanted — пожелание пользователя (кнопка), micError — захват/поток
  // сломался (нет разрешения, guacd не поддерживает) — кнопка гаснет.
  const [micWanted, setMicWanted] = useState(true);
  const micWantedRef = useRef(true);
  const micCtlRef = useRef(null); // {start, stop} текущего подключения
  const [micError, setMicError] = useState(false);
  const [micActive, setMicActive] = useState(false);

  // Автозапуск звука: браузеры держат AudioContext suspended до первого
  // жеста пользователя — возобновляем на первый клик/клавишу (и повторно,
  // контекст может снова уснуть). Воспроизведение звука хоста само
  // подхватывается клиентом: guacamole-common-js создаёт AudioPlayer
  // для входящих audio-потоков автоматически.
  useEffect(() => {
    const unlock = () => {
      try { Guacamole.AudioContextFactory.getAudioContext()?.resume(); } catch { /* нет WebAudio */ }
    };
    window.addEventListener('pointerdown', unlock);
    window.addEventListener('keydown', unlock);
    return () => {
      window.removeEventListener('pointerdown', unlock);
      window.removeEventListener('keydown', unlock);
    };
  }, []);

  const [info, setInfo] = useState(null);
  const [status, setStatus] = useState('connecting'); // connecting|open|closed|error
  const [statusText, setStatusText] = useState('Подключение…');
  const [session, setSession] = useState(0);
  const passRef = useRef('');
  const [askPass, setAskPass] = useState(false);
  const [passInput, setPassInput] = useState('');

  // Карточка подключения: имя для шапки + флаг has_password
  useEffect(() => {
    client.get(`/api/rdp-connections/${id}`)
      .then(({ data }) => {
        const row = data.data;
        setInfo(row);
        if (!row.has_password && !passRef.current) setAskPass(true);
      })
      .catch(() => {
        setStatus('error');
        setStatusText('Подключение не найдено');
      });
  }, [id]);

  const connect = useCallback(() => {
    const box = boxRef.current;
    if (!box) return undefined;

    // Модалка пароля ещё не пройдена — не подключаемся
    if (info && !info.has_password && !passRef.current) return undefined;

    setStatus('connecting');
    setStatusText('Подключение…');
    setMicError(false);
    setMicActive(false);
    box.innerHTML = '';

    let disposed = false;
    let guacClient = null;
    let keyboard = null;
    let mouse = null;
    let touch = null;
    let errorShown = false; // текст ошибки не затирать при закрытии туннеля
    // Разовая синхронизация размера при OPEN туннеля — реализация
    // появляется позже вместе с ResizeObserver-логикой (v1.13.2)
    const syncSizeRef = { current: null };

    const start = async () => {
      let ticket;
      try {
        const body = passRef.current ? { password: passRef.current } : {};
        const { data } = await client.post(`/api/rdp-connections/${id}/session`, body);
        ticket = data.ticket;
      } catch {
        setStatus('error');
        setStatusText('Не удалось получить тикет сессии');
        return;
      }
      if (disposed) return;

      const proto = window.location.protocol === 'https:' ? 'wss' : 'ws';
      // Чётные размеры — часть RDP-серверов капризна к нечётным (v1.11.6)
      const width = Math.max(2, Math.floor((box.clientWidth || 1920) / 2) * 2);
      const height = Math.max(2, Math.floor((box.clientHeight || 1080) / 2) * 2);
      const dpi = Math.round((window.devicePixelRatio || 1) * 96);
      // Query передаём параметром connect() — каноничное использование
      // WebSocketTunnel: сам он склеивает url + "?" + data. Раньше query
      // был в url, а connect() без аргументов добавлял «?undefined»,
      // отравляя значение dpi (v1.11.6)
      const wsBase = `${proto}://${window.location.host}/rdp-ws`;
      const wsQuery = `ticket=${ticket}&width=${width}&height=${height}&dpi=${dpi}`;

      const tunnel = new Guacamole.WebSocketTunnel(wsBase);
      guacClient = new Guacamole.Client(tunnel);
      clientRef.current = guacClient;

      // Состояния guacamole-common-js: CONNECTING/OPEN/UNSTABLE/CLOSED
      // (CONNECTED не существует — из-за этого в v1.11.x статус вечно
      // висел «Подключение…»).
      tunnel.onstatechange = (st) => {
        if (disposed) return;
        if (st === Guacamole.Tunnel.State.OPEN) {
          setStatus('open');
          setStatusText('Подключено');
          if (micWantedRef.current) startMic();
          // Поворот/ресайз во время установки соединения: до OPEN sendSize
          // отбрасывался — разово сверяем размер (v1.13.2)
          syncSizeRef.current?.();
        } else if (st === Guacamole.Tunnel.State.UNSTABLE) {
          setStatus('connecting');
          setStatusText('Соединение нестабильно…');
        } else if (st === Guacamole.Tunnel.State.CLOSED) {
          if (!errorShown) {
            setStatus('closed');
            setStatusText('Соединение закрыто');
          }
        }
      };

      tunnel.onerror = (err) => {
        if (disposed) return;
        errorShown = true;
        setStatus('error');
        // err — Guacamole.Status: у него есть человекочитаемое message
        const msg = err?.message || 'соединение прервано';
        setStatusText(`Ошибка туннеля: ${msg}`);
      };

      guacClient.onerror = (err) => {
        if (disposed) return;
        errorShown = true;
        setStatus('error');
        // В error-инструкции моста лежит читабельное сообщение
        const msg = err?.message || Guacamole.Status?.Code?.[err?.code] || `код ${err?.code}`;
        setStatusText(String(msg));
      };

      guacClient.onname = (name) => {
        document.title = `${name} — RDP`;
      };

      // Буфер обмена: от удалённого хоста — в системный буфер
      guacClient.onclipboard = (stream) => {
        const reader = new Guacamole.StringReader(stream);
        let data = '';
        reader.ontext = (text) => { data += text; };
        reader.onend = () => {
          if (data && navigator.clipboard?.writeText) {
            navigator.clipboard.writeText(data).catch(() => {});
          }
        };
      };

      const display = guacClient.getDisplay();
      const el = display.getElement();
      // Тач-жесты не должны угоняться браузером в скролл/зум страницы
      // (иначе на телефоне палец не двигает курсор, а скроллит вебку)
      el.style.touchAction = 'none';
      el.style.userSelect = 'none';
      box.appendChild(el);

      // ВАЖНО (v1.11.7): applyDisplayScale=true — координаты от DOM-событий
      // в МАСШТАБИРОВАННЫХ css-пикселях канваса (display.scale()), а RDP ждёт
      // координат удалённого дисплея. Без второго аргумента курсор/клики
      // уезжали: позиция делилась масштабом только на стороне сервера.
      const sendMouse = (state) => { guacClient.sendMouseState(state, true); };

      // Мышь (десктоп): движение/ЛКМ/ПКМ/колесо — нативные события мыши.
      // Двойной клик (мышью и двойным тапом на телефоне) система Windows
      // собирает сама по таймингу двух быстрых кликов.
      mouse = new Guacamole.Mouse(el);
      mouse.onmousedown = mouse.onmouseup = mouse.onmousemove = sendMouse;

      // Тач (мобильные): палец ведёт курсор, тап = клик, long-press = ПКМ.
      // В guacamole-common-js 1.5.0 класс называется Guacamole.Mouse.Touchscreen
      // (Guacamole.Touchscreen НЕТ — прежняя проверка молча отключала тач
      // на телефонах, курсор «не ездил» от пальца).
      const TouchscreenCtor = Guacamole.Mouse.Touchscreen || Guacamole.Touchscreen;
      if (TouchscreenCtor) {
        touch = new TouchscreenCtor(el);
        touch.onmousedown = touch.onmouseup = touch.onmousemove = sendMouse;
      }

      // Клавиатура — на документе, чтобы не терять фокус
      keyboard = new Guacamole.Keyboard(document);
      keyboard.onkeydown = (keysym) => { guacClient.sendKeyEvent(1, keysym); };
      keyboard.onkeyup = (keysym) => { guacClient.sendKeyEvent(0, keysym); };

      // Микрофон: поток в guacd по образцу официального веб-клиента —
      // createAudioStream + AudioRecorder; если удалённая сторона закрывает
      // поток (Windows открывает микрофон-устройство только когда его
      // слушает программа), поток пересоздаётся автоматически. Формат —
      // как у эталонного клиента: 44100 Гц стерео.
      const MIC_MIMETYPE = 'audio/L16;rate=44100,channels=2';
      let micStream = null;
      let micFailed = false;
      const startMic = () => {
        if (disposed || micFailed || !micWantedRef.current) return;
        try {
          const stream = guacClient.createAudioStream(MIC_MIMETYPE);
          const recorder = Guacamole.AudioRecorder.getInstance(stream, MIC_MIMETYPE);
          if (!recorder) {
            stream.sendEnd();
            micFailed = true;
            setMicError(true);
            return;
          }
          micStream = stream;
          setMicActive(true);
          recorder.onclose = () => {
            setMicActive(false);
            if (!disposed && !micFailed && micWantedRef.current) startMic();
          };
          recorder.onerror = () => {
            // Нет доступа к микрофону или guacd отклонил поток
            micFailed = true;
            setMicError(true);
            setMicActive(false);
          };
        } catch {
          micFailed = true;
          setMicError(true);
        }
      };
      const stopMic = () => {
        try { if (micStream) micStream.sendEnd(); } catch { /* уже закрыт */ }
        micStream = null;
        setMicActive(false);
      };
      micCtlRef.current = {
        start: startMic,
        stop: stopMic,
      };

      guacClient.connect(wsQuery);

      // Страховка от «вечного Подключения…» (v1.11.6): если за 25 с
      // туннель не открылся — показываем ошибку и даём переподключиться,
      // а не оставляем пользователя перед пустым экраном на минуты
      const connectWatchdog = setTimeout(() => {
        if (!disposed && tunnel.state !== Guacamole.Tunnel.State.OPEN) {
          errorShown = true;
          setStatus('error');
          setStatusText('Сервер не отвечает — попробуйте переподключить');
          try { guacClient.disconnect(); } catch { /* уже мёртв */ }
        }
      }, 25000);
      const origOnState = tunnel.onstatechange;
      tunnel.onstatechange = (st) => {
        if (st === Guacamole.Tunnel.State.OPEN || st === Guacamole.Tunnel.State.CLOSED) {
          clearTimeout(connectWatchdog);
        }
        if (origOnState) origOnState(st);
      };

      // Масштаб дисплея под контейнер. ВАЖНО (v1.11.6): пересчитывать
      // надо и при изменении размеров ДИСПЛЕЯ — до прихода первых кадров
      // они нулевые, и посчитанный тогда масштаб (сотни раз) залипал
      // навсегда: контент рендерился, но был увеличен до невидимости —
      // «пустой» экран при живом соединении.
      const fitScale = () => {
        try {
          const dw = display.getWidth();
          const dh = display.getHeight();
          if (!dw || !dh || !box.clientWidth) return; // размеры ещё неизвестны
          display.scale(Math.min(box.clientWidth / dw, box.clientHeight / dh));
        } catch { /* дисплей ещё не инициализирован */ }
      };
      display.onresize = fitScale;

      // Ресайз контейнера (поворот экрана, ресайз окна, вход/выход
      // из fullscreen) → масштаб пересчитывается СРАЗУ (картинка не
      // «уезжает» даже до ответа сервера), а sendSize шлём с дебаунсом:
      // пересогласование разрешения на Windows — тяжёлая операция
      // (v1.13.2 — resize-method=reconnect: ВНУТРЕННЕЕ переподключение
      // FreeRDP в guacd, 2–4 с чёрного экрана), спамить ею на каждый
      // пиксель непрерывного ресайза нельзя. Чётные размеры — часть
      // серверов капризна к нечётным. Гейт 64px по обеим осям отсеивает
      // мелкий шум (появление/скрытие URL-строки мобильного браузера,
      // погрешности масштабирования) — иначе каждый чих стоил бы
      // полного переподключения RDP.
      let sizeTimer = null;
      let lastSentW = width;
      let lastSentH = height;
      const sendCurrentSize = () => {
        try {
          if (!guacClient || !box.clientWidth) return;
          const w = Math.max(2, Math.floor(box.clientWidth / 2) * 2);
          const h = Math.max(2, Math.floor(box.clientHeight / 2) * 2);
          if (Math.abs(w - lastSentW) < 64 && Math.abs(h - lastSentH) < 64) return;
          // Туннель не OPEN — sendSize внутри клиента молча отбросится;
          // не помечаем размер отправленным, иначе поворот «на лету»
          // во время подключения потерялся бы навсегда
          if (tunnel.state !== Guacamole.Tunnel.State.OPEN) return;
          lastSentW = w;
          lastSentH = h;
          guacClient.sendSize(w, h);
        } catch { /* дисплей ещё не инициализирован */ }
      };
      syncSizeRef.current = sendCurrentSize;
      const ro = new ResizeObserver(() => {
        fitScale();
        clearTimeout(sizeTimer);
        sizeTimer = setTimeout(sendCurrentSize, 700);
      });
      ro.observe(box);

      return () => { clearTimeout(sizeTimer); ro.disconnect(); };
    };

    let cleanupRo;
    start().then((c) => { cleanupRo = c; });

    return () => {
      disposed = true;
      try { micCtlRef.current?.stop(); } catch { /* ok */ }
      micCtlRef.current = null;
      cleanupRo?.();
      try { keyboard && (keyboard.onkeydown = keyboard.onkeyup = null); } catch { /* ok */ }
      try { guacClient && guacClient.disconnect(); } catch { /* уже отключён */ }
      clientRef.current = null;
    };
  }, [id, info]);

  useEffect(() => {
    if (!info) return undefined;
    return connect();
  }, [connect, session, info]);

  /** Кнопка «Вставить»: системный буфер → удалённый хост. */
  const paste = async () => {
    const guac = clientRef.current;
    if (!guac) return;
    try {
      const text = await navigator.clipboard.readText();
      if (!text) return;
      const stream = guac.createClipboardStream('text/plain');
      const writer = new Guacamole.StringWriter(stream);
      writer.sendText(text);
      writer.sendEnd();
    } catch {
      setStatusText('Браузер не дал доступ к буферу — разрешите в настройках сайта');
    }
  };

  const statusColor = { connecting: 'warning', open: 'success', closed: 'default', error: 'error' }[status];
  const title = info ? `${info.name} (${info.login}@${info.host})` : 'Рабочий стол';

  return (
    <Box
      ref={rootRef}
      sx={{
        display: 'flex',
        flexDirection: 'column',
        height: 'calc(100vh - 130px)',
        // В fullscreen элемент сам становится вьюпортом: отступ под шапку
        // приложения не нужен — иначе снизу мёртвая полоса; чёрный фон,
        // чтобы letterbox-полосы вокруг рабочего стола не выглядели дырой
        '&:fullscreen': {
          height: '100vh',
          // Фон НЕ затемняем: шапка страницы рисуется цветами светлой
          // темы и на чёрном стала бы нечитаемой; чёрное полотно и так
          // занимает почти весь экран — рамка в несколько пикселей
          // светлого фона роли не играет
          p: { xs: 0.5, md: 1 },
        },
      }}
    >
      <PageHeader
        title={title}
        crumbs={(
          <Link component={RouterLink} to="/connections?tab=rdp" underline="hover" color="inherit">
            Подключения
          </Link>
        )}
        actions={
          <>
            <Chip size="small" label={statusText} color={statusColor} variant="outlined" />
            <Tooltip
              title={
                micError
                  ? 'Микрофон недоступен (разрешение/поддержка) — звук только на приём'
                  : micActive
                    ? 'Микрофон включён — нажмите, чтобы выключить'
                    : 'Микрофон выключен — нажмите, чтобы диктовать на удалённый хост'
              }
            >
              <span>
                <IconButton
                  size="small"
                  disabled={status !== 'open' || micError}
                  color={micActive ? 'primary' : 'default'}
                  onClick={() => {
                    const next = !micWanted;
                    setMicWanted(next);
                    micWantedRef.current = next;
                    if (next) micCtlRef.current?.start();
                    else micCtlRef.current?.stop();
                  }}
                >
                  {micWanted && !micError ? <MicIcon fontSize="small" /> : <MicOffIcon fontSize="small" />}
                </IconButton>
              </span>
            </Tooltip>
            <Tooltip title="Вставить из буфера в удалённый хост">
              <span>
                <IconButton size="small" onClick={paste} disabled={status !== 'open'}>
                  <ContentPasteIcon fontSize="small" />
                </IconButton>
              </span>
            </Tooltip>
            {fsSupported && (
              <Tooltip title={isFullscreen ? 'Выйти из полноэкранного режима' : 'На весь экран'}>
                <IconButton size="small" onClick={toggleFullscreen}>
                  {isFullscreen ? <FullscreenExitIcon fontSize="small" /> : <FullscreenIcon fontSize="small" />}
                </IconButton>
              </Tooltip>
            )}
            {(status === 'closed' || status === 'error') && (
              <Button
                size="small"
                variant="outlined"
                startIcon={<RefreshIcon />}
                onClick={() => setSession((s) => s + 1)}
              >
                Переподключить
              </Button>
            )}
          </>
        }
      />

      <AppDialog open={askPass} onClose={() => navigate('/connections?tab=rdp')} maxWidth="xs" fullWidth>
        <DialogTitle>Пароль для {info?.login}@{info?.host}</DialogTitle>
        <DialogContent sx={{ display: 'flex', flexDirection: 'column', gap: 2, pt: 2 }}>
          <Typography variant="body2" color="text.secondary">
            В подключении не сохранён пароль. Введите его — он используется
            один раз для этой сессии и нигде не сохраняется.
          </Typography>
          <TextField
            autoFocus
            label="Пароль"
            type="password"
            value={passInput}
            onChange={(e) => setPassInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && passInput) {
                passRef.current = passInput;
                setAskPass(false);
                setSession((v) => v + 1);
              }
            }}
            fullWidth
          />
        </DialogContent>
        <DialogActions>
          <Button onClick={() => navigate('/connections?tab=rdp')}>Отмена</Button>
          <Button
            variant="contained"
            disabled={!passInput}
            onClick={() => {
              passRef.current = passInput;
              setAskPass(false);
              setSession((v) => v + 1);
            }}
          >
            Подключиться
          </Button>
        </DialogActions>
      </AppDialog>

      <Box
        ref={boxRef}
        sx={{
          flexGrow: 1,
          minHeight: 200,
          bgcolor: '#000',
          borderRadius: 2,
          overflow: 'hidden',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
        }}
      />
    </Box>
  );
}
