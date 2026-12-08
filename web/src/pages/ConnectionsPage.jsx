import { useCallback, useState } from 'react';
import {
  Box,
  Button,
  Card,
  CardContent,
  DialogActions,
  DialogContent,
  DialogTitle,
  Divider,
  IconButton,
  InputAdornment,
  MenuItem,
  Snackbar,
  TextField,
  Tooltip,
  Typography,
} from '@mui/material';
import TerminalIcon from '@mui/icons-material/Terminal';
import UploadFileIcon from '@mui/icons-material/UploadFile';
import VpnKeyIcon from '@mui/icons-material/VpnKey';
import VisibilityIcon from '@mui/icons-material/Visibility';
import VisibilityOffIcon from '@mui/icons-material/VisibilityOff';
import { useNavigate } from 'react-router-dom';
import client from '../api/client';
import AppDialog from '../components/AppDialog';
import PageHeader from '../components/PageHeader';
import Reference from '../components/Reference';

const emptyForm = {
  name: '', host: '', port: 22, login: '', password: '', note: '',
  privateKey: null, keyPassphrase: '', clearPassword: false, clearPrivateKey: false,
};

/** Секреты ушедшие в БД с сервера не читаем — только флаги has_*. */
const authLabel = (row) => [
  row?.has_private_key && 'ключ',
  row?.has_password && 'пароль',
].filter(Boolean).join(' + ') || 'не задана — спросим при подключении';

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
  const [pwOptions, setPwOptions] = useState(null); // записи справочника паролей для селекта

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
      // Секреты с сервера не приходят (hidden) — пусто = «не менять»
      password: '',
      privateKey: null,
      keyPassphrase: '',
      clearPassword: false,
      clearPrivateKey: false,
      note: row.note ?? '',
    } : { ...emptyForm });
    setShowPass(false);
    setDlg({ row: row ?? null, id: row?.id ?? null });
    // Лениво грузим записи справочника паролей для селекта-подстановки
    if (!pwOptions) {
      client.get('/api/password-entries', { params: { all: 1 } })
        .then(({ data }) => setPwOptions(data.data ?? []))
        .catch(() => setPwOptions([]));
    }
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
      if (form.privateKey) payload.private_key = form.privateKey;
      if (form.keyPassphrase) payload.key_passphrase = form.keyPassphrase;
      if (form.clearPassword) payload.clear_password = true;
      if (form.clearPrivateKey) payload.clear_private_key = true;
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
          {(pwOptions ?? []).length > 0 && (
            <TextField
              select
              label="Подставить пароль из справочника"
              value=""
              onChange={(e) => {
                const entry = pwOptions.find((p) => p.id === e.target.value);
                if (entry?.password) {
                  setForm((f) => ({ ...f, password: entry.password, clearPassword: false }));
                  setMessage(`Пароль записи «${entry.name}» подставлен в поле`);
                }
              }}
              helperText="Пароль выбранной записи копируется в поле ниже"
            >
              {(pwOptions ?? []).map((entry) => (
                <MenuItem key={entry.id} value={entry.id}>
                  {entry.folder?.name ? `${entry.folder.name} / ` : ''}{entry.name}
                  {entry.login ? ` (${entry.login})` : ''}
                </MenuItem>
              ))}
            </TextField>
          )}
          <TextField
            label="Пароль"
            type={showPass ? 'text' : 'password'}
            value={form.password}
            onChange={(e) => setForm((f) => ({ ...f, password: e.target.value, clearPassword: false }))}
            helperText={dlg?.id
              ? (dlg.row?.has_password && !form.clearPassword
                  ? 'Пароль сохранён — пусто оставит как есть'
                  : 'Хранится зашифрованным')
              : 'Хранится зашифрованным; можно оставить пустым — спросим при подключении'}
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
          {dlg?.row?.has_password && !form.clearPassword && !form.password && (
            <Button
              size="small"
              color="error"
              sx={{ alignSelf: 'flex-start', mt: -1 }}
              onClick={() => setForm((f) => ({ ...f, clearPassword: true }))}
            >
              Удалить сохранённый пароль
            </Button>
          )}
          {form.clearPassword && (
            <Typography variant="caption" color="error">
              Сохранённый пароль будет удалён при сохранении.
              <Button size="small" onClick={() => setForm((f) => ({ ...f, clearPassword: false }))}>отмена</Button>
            </Typography>
          )}

          <Divider textAlign="left">
            <Typography variant="caption" color="text.secondary">или ключ</Typography>
          </Divider>

          {/* Приватный ключ: файл читается в память, на сервер уходит при сохранении */}
          <input
            type="file"
            id="ssh-key-file"
            style={{ display: 'none' }}
            onChange={(e) => {
              const file = e.target.files?.[0];
              e.target.value = '';
              if (!file) return;
              if (file.size > 16000) { setMessage('Файл ключа слишком большой'); return; }
              const reader = new FileReader();
              reader.onload = () => {
                const text = String(reader.result ?? '');
                if (!text.includes('PRIVATE KEY')) {
                  setMessage('Это не похоже на приватный ключ (нет PEM-оглавления)');
                  return;
                }
                setForm((f) => ({ ...f, privateKey: text.trim(), clearPrivateKey: false }));
              };
              reader.readAsText(file);
            }}
          />
          {form.privateKey ? (
            <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
              <VpnKeyIcon fontSize="small" color="success" />
              <Typography variant="body2" sx={{ flexGrow: 1 }}>
                Новый ключ загружен ({(form.privateKey.length / 1024).toFixed(1)} КБ)
              </Typography>
              <Button size="small" color="error" onClick={() => setForm((f) => ({ ...f, privateKey: null }))}>
                убрать
              </Button>
            </Box>
          ) : dlg?.row?.has_private_key && !form.clearPrivateKey ? (
            <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
              <VpnKeyIcon fontSize="small" color="success" />
              <Typography variant="body2" sx={{ flexGrow: 1 }}>Приватный ключ сохранён</Typography>
              <Button size="small" component="label" htmlFor="ssh-key-file">заменить</Button>
              <Button size="small" color="error" onClick={() => setForm((f) => ({ ...f, clearPrivateKey: true }))}>
                удалить
              </Button>
            </Box>
          ) : (
            <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
              {form.clearPrivateKey && (
                <Typography variant="caption" color="error" sx={{ flexGrow: 1 }}>
                  Ключ будет удалён при сохранении.
                  <Button size="small" onClick={() => setForm((f) => ({ ...f, clearPrivateKey: false }))}>отмена</Button>
                </Typography>
              )}
              <Button
                size="small"
                variant="outlined"
                component="label"
                htmlFor="ssh-key-file"
                startIcon={<UploadFileIcon />}
              >
                Загрузить приватный ключ
              </Button>
            </Box>
          )}
          {(form.privateKey || (dlg?.row?.has_private_key && !form.clearPrivateKey)) && (
            <TextField
              label="Парольная фраза ключа"
              type={showPass ? 'text' : 'password'}
              value={form.keyPassphrase}
              onChange={(e) => setForm((f) => ({ ...f, keyPassphrase: e.target.value }))}
              helperText={dlg?.id ? 'Пусто — оставить прежнюю; если ключ без фразы — оставьте пустым' : 'Если ключ без фразы — оставьте пустым'}
              fullWidth
            />
          )}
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
