import { useCallback, useState } from 'react';
import {
  Box,
  Button,
  Card,
  CardContent,
  DialogActions,
  DialogContent,
  DialogTitle,
  IconButton,
  InputAdornment,
  Snackbar,
  TextField,
  Tooltip,
  Typography,
} from '@mui/material';
import TerminalIcon from '@mui/icons-material/Terminal';
import VisibilityIcon from '@mui/icons-material/Visibility';
import VisibilityOffIcon from '@mui/icons-material/VisibilityOff';
import { useNavigate } from 'react-router-dom';
import client from '../api/client';
import AppDialog from '../components/AppDialog';
import PageHeader from '../components/PageHeader';
import Reference from '../components/Reference';

const emptyForm = { name: '', host: '', port: 22, login: '', password: '', note: '' };

/** Справочник SSH-подключений (v1.10.0) — страница «Подключения». */
export default function ConnectionsPage() {
  const navigate = useNavigate();
  const [refreshKey, setRefreshKey] = useState(0);
  const [dlg, setDlg] = useState(null); // {id|null} — диалог создания/правки
  const [form, setForm] = useState(emptyForm);
  const [showPass, setShowPass] = useState(false);
  const [saving, setSaving] = useState(false);
  const [delConfirm, setDelConfirm] = useState(null); // id записи в режиме подтверждения
  const [message, setMessage] = useState('');

  const fetchRows = useCallback(async (params) => {
    const { data } = await client.get('/api/ssh-connections', { params });
    return { data: data.data, total: data.meta?.total ?? data.data.length };
  }, []);

  const openDlg = (row) => {
    setForm(row ? {
      name: row.name,
      host: row.host,
      port: row.port,
      login: row.login ?? '',
      // Пароль с сервера не приходит (hidden) — пусто = «не менять»
      password: '',
      note: row.note ?? '',
    } : { ...emptyForm });
    setShowPass(false);
    setDlg({ id: row?.id ?? null });
  };

  const save = async () => {
    if (!form.name.trim() || !form.host.trim() || !form.login.trim()) return;
    setSaving(true);
    try {
      const payload = {
        name: form.name.trim(),
        host: form.host.trim(),
        port: Number(form.port) || 22,
        login: form.login.trim(),
        note: form.note.trim() || null,
      };
      if (form.password) payload.password = form.password;
      if (dlg.id) await client.put(`/api/ssh-connections/${dlg.id}`, payload);
      else await client.post('/api/ssh-connections', payload);
      setDlg(null);
      setRefreshKey((k) => k + 1);
    } catch {
      setMessage('Не удалось сохранить подключение');
    } finally {
      setSaving(false);
    }
  };

  // window.confirm в webview/PWA молча возвращает false — только
  // inline-подтверждение: первый клик окрашивает кнопку, второй удаляет.
  const remove = async (row) => {
    if (delConfirm !== row.id) {
      setDelConfirm(row.id);
      setTimeout(() => setDelConfirm((cur) => (cur === row.id ? null : cur)), 3000);
      return;
    }
    setDelConfirm(null);
    try {
      await client.delete(`/api/ssh-connections/${row.id}`);
      setRefreshKey((k) => k + 1);
    } catch {
      setMessage('Не удалось удалить подключение');
    }
  };

  return (
    <Box>
      <PageHeader title="Подключения" />
      <Card>
        <CardContent>
          <Reference
            meta={{
              label: 'SSH-подключения',
              addLabel: 'Добавить подключение',
              columns: [
                { key: 'name', label: 'Название' },
                { key: 'host', label: 'Хост', render: (r) => `${r.host}:${r.port}` },
                { key: 'login', label: 'Логин' },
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
            onAdd={() => openDlg(null)}
            onEdit={openDlg}
            onDelete={remove}
            extraActions={(row) => (
              <>
                {delConfirm === row.id && (
                  <Typography component="span" variant="caption" color="error" sx={{ mr: 0.5 }}>
                    точно?
                  </Typography>
                )}
                <Tooltip title="Открыть терминал">
                  <IconButton
                    size="small"
                    onClick={(e) => { e.stopPropagation(); navigate(`/connections/${row.id}/terminal`); }}
                  >
                    <TerminalIcon sx={{ fontSize: 16 }} color="primary" />
                  </IconButton>
                </Tooltip>
              </>
            )}
            empty="Подключений пока нет — нажмите «Добавить подключение»."
          />
        </CardContent>
      </Card>

      <AppDialog open={!!dlg} onClose={() => setDlg(null)} maxWidth="xs" fullWidth>
        <DialogTitle>{dlg?.id ? 'Изменить подключение' : 'Новое подключение'}</DialogTitle>
        <DialogContent sx={{ display: 'flex', flexDirection: 'column', gap: 2, pt: 2 }}>
          <TextField
            autoFocus
            label="Название"
            value={form.name}
            onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))}
            fullWidth
          />
          <TextField
            label="Хост"
            placeholder="192.168.1.10 или example.com"
            value={form.host}
            onChange={(e) => setForm((f) => ({ ...f, host: e.target.value }))}
            fullWidth
          />
          <TextField
            label="Порт"
            type="number"
            value={form.port}
            onChange={(e) => setForm((f) => ({ ...f, port: e.target.value }))}
            slotProps={{ htmlInput: { min: 1, max: 65535 } }}
          />
          <TextField
            label="Логин"
            value={form.login}
            onChange={(e) => setForm((f) => ({ ...f, login: e.target.value }))}
            fullWidth
          />
          <TextField
            label="Пароль"
            type={showPass ? 'text' : 'password'}
            value={form.password}
            onChange={(e) => setForm((f) => ({ ...f, password: e.target.value }))}
            helperText={dlg?.id ? 'Оставьте пустым, чтобы не менять' : 'Хранится зашифрованным'}
            fullWidth
            slotProps={{
              input: {
                endAdornment: (
                  <InputAdornment position="end">
                    <IconButton size="small" onClick={() => setShowPass((v) => !v)}>
                      {showPass ? <VisibilityOffIcon fontSize="small" /> : <VisibilityIcon fontSize="small" />}
                    </IconButton>
                  </InputAdornment>
                ),
              },
            }}
          />
          <TextField
            label="Заметка"
            value={form.note}
            onChange={(e) => setForm((f) => ({ ...f, note: e.target.value }))}
            multiline
            minRows={2}
            fullWidth
          />
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setDlg(null)}>Отмена</Button>
          <Button
            variant="contained"
            disabled={saving || !form.name.trim() || !form.host.trim() || !form.login.trim()}
            onClick={save}
          >
            Сохранить
          </Button>
        </DialogActions>
      </AppDialog>

      <Snackbar
        open={!!message}
        autoHideDuration={4000}
        onClose={() => setMessage('')}
        message={message}
      />
    </Box>
  );
}
