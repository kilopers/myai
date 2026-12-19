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
import { Link as RouterLink, useNavigate, useParams } from 'react-router-dom';
import Guacamole from 'guacamole-common-js';
import client from '../api/client';
import AppDialog from '../components/AppDialog';
import PageHeader from '../components/PageHeader';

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
  const clientRef = useRef(null);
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
    box.innerHTML = '';

    let disposed = false;
    let guacClient = null;
    let keyboard = null;
    let mouse = null;
    let touch = null;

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
      const width = box.clientWidth || 1920;
      const height = box.clientHeight || 1080;
      const dpi = Math.round((window.devicePixelRatio || 1) * 96);
      const wsUrl = `${proto}://${window.location.host}/rdp-ws?ticket=${ticket}`
        + `&width=${width}&height=${height}&dpi=${dpi}`;

      const tunnel = new Guacamole.WebSocketTunnel(wsUrl);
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
        } else if (st === Guacamole.Tunnel.State.UNSTABLE) {
          setStatus('connecting');
          setStatusText('Соединение нестабильно…');
        } else if (st === Guacamole.Tunnel.State.CLOSED) {
          setStatus((cur) => (cur === 'error' ? cur : 'closed'));
          setStatusText((cur) => (cur.startsWith('Ошибка') ? cur : 'Соединение закрыто'));
        }
      };

      tunnel.onerror = (err) => {
        if (disposed) return;
        setStatus('error');
        // err — Guacamole.Status: у него есть человекочитаемое message
        const msg = err?.message || 'соединение прервано';
        setStatusText(`Ошибка туннеля: ${msg}`);
      };

      guacClient.onerror = (err) => {
        if (disposed) return;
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
      box.appendChild(el);

      // Мышь
      mouse = new Guacamole.Mouse(el);
      mouse.onmousedown = mouse.onmouseup = mouse.onmousemove = (state) => {
        guacClient.sendMouseState(state);
      };

      // Тач (мобильные)
      if (Guacamole.Touchscreen) {
        touch = new Guacamole.Touchscreen(el);
        touch.onmousedown = touch.onmouseup = touch.onmousemove = (state) => {
          guacClient.sendMouseState(state);
        };
      }

      // Клавиатура — на документе, чтобы не терять фокус
      keyboard = new Guacamole.Keyboard(document);
      keyboard.onkeydown = (keysym) => { guacClient.sendKeyEvent(1, keysym); };
      keyboard.onkeyup = (keysym) => { guacClient.sendKeyEvent(0, keysym); };

      guacClient.connect();

      // Ресайз контейнера → RDP Display Update (guacd 1.5 умеет;
      // старый хост просто проигнорирует)
      const ro = new ResizeObserver(() => {
        try {
          if (guacClient && box.clientWidth > 0) {
            guacClient.sendSize(box.clientWidth, box.clientHeight);
          }
          display.scale(Math.min(
            box.clientWidth / (display.getWidth() || 1),
            box.clientHeight / (display.getHeight() || 1),
          ));
        } catch { /* дисплей ещё не инициализирован */ }
      });
      ro.observe(box);

      return () => ro.disconnect();
    };

    let cleanupRo;
    start().then((c) => { cleanupRo = c; });

    return () => {
      disposed = true;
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
    <Box sx={{ display: 'flex', flexDirection: 'column', height: 'calc(100vh - 130px)' }}>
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
            <Tooltip title="Вставить из буфера в удалённый хост">
              <span>
                <IconButton size="small" onClick={paste} disabled={status !== 'open'}>
                  <ContentPasteIcon fontSize="small" />
                </IconButton>
              </span>
            </Tooltip>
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
