import { useCallback, useState } from 'react';
import {
  Box,
  Card,
  CardContent,
  IconButton,
  Snackbar,
  Tab,
  Tabs,
  Tooltip,
  Typography,
} from '@mui/material';
import TerminalIcon from '@mui/icons-material/Terminal';
import DesktopWindowsIcon from '@mui/icons-material/DesktopWindows';
import { useNavigate, useSearchParams } from 'react-router-dom';
import client from '../api/client';
import PageHeader from '../components/PageHeader';
import Reference from '../components/Reference';
import ConnectionDialog from '../components/connections/ConnectionDialog';

/**
 * Список подключений одного типа (ssh/rdp) на Reference — общий для
 * обеих вкладок: колонки и CRUD одинаковые, различаются иконка
 * запуска, маршрут сессии и рендер логина (у rdp — DOMAIN\login).
 */
function ConnectionList({ kind, pwOptions, onError }) {
  const navigate = useNavigate();
  const isSsh = kind === 'ssh';
  const [refreshKey, setRefreshKey] = useState(0);
  const [dlg, setDlg] = useState(null); // {row|null}
  const [delConfirm, setDelConfirm] = useState(null);

  const fetchRows = useCallback(async (params) => {
    const { data } = await client.get(`/api/${kind}-connections`, { params });
    return { data: data.data, total: data.meta?.total ?? data.data.length };
  }, [kind]);

  // window.confirm в webview/PWA молча возвращает false — только
  // inline-подтверждение: первый клик спрашивает, второй удаляет.
  const remove = async (row) => {
    if (delConfirm !== row.id) {
      setDelConfirm(row.id);
      setTimeout(() => setDelConfirm((cur) => (cur === row.id ? null : cur)), 3000);
      return;
    }
    setDelConfirm(null);
    try {
      await client.delete(`/api/${kind}-connections/${row.id}`);
      setRefreshKey((k) => k + 1);
    } catch {
      onError('Не удалось удалить подключение');
    }
  };

  const openSession = (row) => {
    navigate(isSsh ? `/connections/${row.id}/terminal` : `/connections/rdp/${row.id}`);
  };

  return (
    <>
      <Reference
        meta={{
          label: isSsh ? 'SSH-подключения' : 'RDP-подключения',
          addLabel: 'Добавить подключение',
          columns: [
            { key: 'name', label: 'Название' },
            { key: 'host', label: 'Хост', render: (r) => `${r.host}:${r.port}` },
            { key: 'login', label: 'Логин', render: (r) => (
              isSsh || !r.domain ? r.login : `${r.domain}\\${r.login}`
            ) },
            { key: 'note', label: 'Заметка', render: (r) => (
              <Typography variant="body2" color="text.secondary" noWrap sx={{ maxWidth: 260 }}>
                {r.note || '—'}
              </Typography>
            ) },
          ],
          filters: [{ name: 'q', label: 'Поиск', type: 'text' }],
          can: { create: true, edit: true, delete: true },
        }}
        fetch={fetchRows}
        refreshKey={refreshKey}
        onAdd={() => setDlg({ row: null })}
        onEdit={(row) => setDlg({ row })}
        onDelete={remove}
        extraActions={(row) => (
          <>
            {delConfirm === row.id && (
              <Typography component="span" variant="caption" color="error" sx={{ mr: 0.5 }}>
                точно?
              </Typography>
            )}
            <Tooltip title={isSsh ? 'Открыть терминал' : 'Открыть рабочий стол'}>
              <IconButton size="small" onClick={(e) => { e.stopPropagation(); openSession(row); }}>
                {isSsh
                  ? <TerminalIcon sx={{ fontSize: 16 }} color="primary" />
                  : <DesktopWindowsIcon sx={{ fontSize: 16 }} color="primary" />}
              </IconButton>
            </Tooltip>
          </>
        )}
        empty="Подключений пока нет — нажмите «Добавить подключение»."
      />
      {dlg && (
        <ConnectionDialog
          open
          kind={kind}
          row={dlg.row}
          pwOptions={pwOptions}
          onClose={() => setDlg(null)}
          onSaved={() => { setDlg(null); setRefreshKey((k) => k + 1); }}
        />
      )}
    </>
  );
}

/** Страница «Подключения»: вкладки SSH / RDP (v1.11.0). */
export default function ConnectionsPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const tab = searchParams.get('tab') === 'rdp' ? 'rdp' : 'ssh';
  const [pwOptions, setPwOptions] = useState(null);
  const [message, setMessage] = useState('');

  // Лениво грузим записи справочника паролей для селекта-подстановки
  // (один раз на страницу — используется в обоих типах подключений)
  if (pwOptions === null) {
    client.get('/api/password-entries', { params: { all: 1 } })
      .then(({ data }) => setPwOptions(data.data ?? []))
      .catch(() => setPwOptions([]));
  }

  return (
    <Box>
      <PageHeader title="Подключения" />
      <Tabs
        value={tab}
        onChange={(_, v) => setSearchParams(v === 'rdp' ? { tab: 'rdp' } : {}, { replace: true })}
        sx={{ mb: 2 }}
      >
        <Tab value="ssh" label="SSH" icon={<TerminalIcon fontSize="small" />} iconPosition="start" />
        <Tab value="rdp" label="RDP" icon={<DesktopWindowsIcon fontSize="small" />} iconPosition="start" />
      </Tabs>
      <Card>
        <CardContent>
          {/* key=tab: при смене вкладки Reference НЕ перезагружается сам
              (его эффект следит за page/refreshKey/extraParams, а не за
              идентичностью fetch-колбэка) — перемонтируем список, чтобы
              таблица сразу показывала записи нужного типа (v1.11.8). */}
          <ConnectionList key={tab} kind={tab} pwOptions={pwOptions ?? []} onError={setMessage} />
        </CardContent>
      </Card>
      <Snackbar
        open={!!message}
        autoHideDuration={4000}
        onClose={() => setMessage('')}
        message={message}
      />
    </Box>
  );
}
