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
import { Link as RouterLink, useNavigate, useParams } from 'react-router-dom';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { ClipboardAddon } from '@xterm/addon-clipboard';
import '@xterm/xterm/css/xterm.css';
import client from '../api/client';
import AppDialog from '../components/AppDialog';
import PageHeader from '../components/PageHeader';
import useFullscreen from '../hooks/useFullscreen';

/**
 * Браузерный SSH-терминал (v1.10.0): xterm.js ↔ WebSocket /term-ws ↔
 * terminal-сервис (ssh2). Креды в браузер не приходят — только
 * одноразовый тикет (60 с), который мост сам обменивает у Laravel.
 */
export default function TerminalPage() {
  const { id } = useParams();
  const navigate = useNavigate();
  const boxRef = useRef(null);
  const rootRef = useRef(null);
  const termRef = useRef(null);
  // Полноэкранный режим «как у видео» (v1.11.9): пересчёт колонок/строк
  // при входе/выходе делает уже живущий ResizeObserver на контейнере
  const { supported: fsSupported, isFullscreen, toggle: toggleFullscreen } = useFullscreen(rootRef);
  const wsRef = useRef(null);
  const fitRef = useRef(null);
  const [info, setInfo] = useState(null); // подключение из справочника
  const [status, setStatus] = useState('connecting'); // connecting|open|closed|error
  const [statusText, setStatusText] = useState('Подключение…');
  const [session, setSession] = useState(0); // бамп — переподключение
  // Пароль сессии: у подключения без сохранённых секретов спрашиваем
  // в модалке до подключения; живёт только в ref, разово уходит в тикет.
  const passRef = useRef('');
  const [askPass, setAskPass] = useState(false);
  const [passInput, setPassInput] = useState('');

  // Карточка подключения: имя для шапки + флаги авторизации. Если
  // секретов нет — сначала модалка ввода пароля, потом подключение.
  useEffect(() => {
    client.get(`/api/ssh-connections/${id}`)
      .then(({ data }) => {
        const row = data.data;
        setInfo(row);
        if (!row.has_password && !row.has_private_key && !passRef.current) {
          setAskPass(true);
        }
      })
      .catch(() => {
        setStatus('error');
        setStatusText('Подключение не найдено');
      });
  }, [id]);

  const connect = useCallback(() => {
    const box = boxRef.current;
    if (!box) return undefined;

    setStatus('connecting');
    setStatusText('Подключение…');

    // Терминал создаём один раз на сессию; при переподключении — новый.
    box.innerHTML = '';
    const term = new Terminal({
      cursorBlink: true,
      fontSize: 14,
      fontFamily: '"JetBrains Mono", "Fira Code", Menlo, Consolas, monospace',
      theme: { background: '#0d1117' },
      scrollback: 5000,
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    // Ctrl+Shift+C/V — копирование/вставка через системный буфер
    term.loadAddon(new ClipboardAddon());
    term.open(box);
    fit.fit();
    term.focus();
    termRef.current = term;
    fitRef.current = fit;

    let ws = null;
    let disposed = false;

    const openWs = async () => {
      // Ждём решения модалки: секретов нет, пароль ещё не введён
      if (info && !info.has_password && !info.has_private_key && !passRef.current) {
        return;
      }
      let ticket;
      try {
        const body = passRef.current ? { password: passRef.current } : {};
        const { data } = await client.post(`/api/ssh-connections/${id}/session`, body);
        ticket = data.ticket;
      } catch {
        setStatus('error');
        setStatusText('Не удалось получить тикет сессии');
        term.writeln('\x1b[31mНе удалось получить тикет сессии\x1b[0m');
        return;
      }
      if (disposed) return;

      const proto = window.location.protocol === 'https:' ? 'wss' : 'ws';
      ws = new WebSocket(`${proto}://${window.location.host}/term-ws?ticket=${ticket}`);
      ws.binaryType = 'arraybuffer';
      wsRef.current = ws;

      ws.onopen = () => {
        setStatus('open');
        setStatusText('Подключено');
        const size = fit.proposeDimensions();
        ws.send(JSON.stringify({ type: 'init', cols: size?.cols ?? 80, rows: size?.rows ?? 24 }));
      };

      ws.onmessage = (ev) => {
        // Сырые фреймы — поток shell; JSON-строки — служебные
        if (typeof ev.data === 'string' && ev.data.startsWith('{')) {
          try {
            const msg = JSON.parse(ev.data);
            if (msg.type === 'error') {
              term.writeln(`\r\n\x1b[31m${msg.message}\x1b[0m`);
              setStatus('error');
              setStatusText(msg.message);
              return;
            }
            if (msg.type === 'status') {
              term.writeln(`\r\n\x1b[33m${msg.message}\x1b[0m`);
              return;
            }
          } catch { /* не JSON — значит данные */ }
        }
        term.write(typeof ev.data === 'string' ? ev.data : new Uint8Array(ev.data));
      };

      ws.onclose = () => {
        if (disposed) return;
        setStatus((cur) => {
          if (cur !== 'error') setStatusText('Соединение закрыто');
          return cur === 'error' ? cur : 'closed';
        });
      };

      ws.onerror = () => {
        if (disposed) return;
        setStatus('error');
        setStatusText('Ошибка WebSocket-подключения');
      };
    };

    openWs();

    const inputSub = term.onData((data) => {
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'input', data }));
      }
    });

    // Ресайз: ResizeObserver на контейнер → fit + сообщение мосту
    const ro = new ResizeObserver(() => {
      try {
        fit.fit();
        const size = fit.proposeDimensions();
        if (ws && ws.readyState === WebSocket.OPEN && size) {
          ws.send(JSON.stringify({ type: 'resize', cols: size.cols, rows: size.rows }));
        }
      } catch { /* контейнер скрыт */ }
    });
    ro.observe(box);

    return () => {
      disposed = true;
      ro.disconnect();
      inputSub.dispose();
      try { ws && ws.close(); } catch { /* уже закрыт */ }
      term.dispose();
    };
  }, [id]);

  // Коннектимся только после загрузки карточки: от флагов has_*
  // зависит, нужен ли пароль сессии из модалки.
  useEffect(() => {
    if (!info) return undefined;
    return connect();
  }, [connect, session, info]);

  /** Кнопка «Вставить»: clipboard API — HTTPS, denial обрабатываем. */
  const paste = async () => {
    try {
      const text = await navigator.clipboard.readText();
      const ws = wsRef.current;
      if (text && ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'input', data: text }));
      }
    } catch {
      setStatusText('Браузер не дал доступ к буферу — используйте Ctrl+Shift+V');
    }
  };

  const statusColor = { connecting: 'warning', open: 'success', closed: 'default', error: 'error' }[status];
  const title = info ? `${info.name} (${info.login}@${info.host})` : 'Терминал';

  return (
    <Box
      ref={rootRef}
      sx={{
        display: 'flex',
        flexDirection: 'column',
        height: 'calc(100vh - 130px)',
        // В fullscreen отступ под шапку приложения не нужен — иначе
        // снизу мёртвая полоса (v1.11.9)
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
          <Link component={RouterLink} to="/connections" underline="hover" color="inherit">
            Подключения
          </Link>
        )}
        actions={
          <>
            <Chip size="small" label={statusText} color={statusColor} variant="outlined" />
            <Tooltip title="Вставить из буфера">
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
      <AppDialog open={askPass} onClose={() => navigate('/connections')} maxWidth="xs" fullWidth>
        <DialogTitle>Пароль для {info?.login}@{info?.host}</DialogTitle>
        <DialogContent sx={{ display: 'flex', flexDirection: 'column', gap: 2, pt: 2 }}>
          <Typography variant="body2" color="text.secondary">
            В подключении не сохранены ни пароль, ни ключ. Введите пароль —
            он используется один раз для этой сессии и нигде не сохраняется.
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
          <Button onClick={() => navigate('/connections')}>Отмена</Button>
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
          bgcolor: '#0d1117',
          borderRadius: 2,
          p: 1,
          overflow: 'hidden',
          '& .xterm': { height: '100%' },
        }}
      />
    </Box>
  );
}
