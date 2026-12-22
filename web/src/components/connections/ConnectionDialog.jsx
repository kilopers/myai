import { useEffect, useState } from 'react';
import {
  Box,
  Button,
  DialogActions,
  DialogContent,
  DialogTitle,
  Divider,
  IconButton,
  InputAdornment,
  MenuItem,
  TextField,
  Typography,
} from '@mui/material';
import UploadFileIcon from '@mui/icons-material/UploadFile';
import VisibilityIcon from '@mui/icons-material/Visibility';
import VisibilityOffIcon from '@mui/icons-material/VisibilityOff';
import VpnKeyIcon from '@mui/icons-material/VpnKey';
import client from '../../api/client';
import AppDialog from '../AppDialog';

const emptyForm = {
  name: '', host: '', port: null, login: '', domain: '', password: '', note: '',
  privateKey: null, keyPassphrase: '', clearPassword: false, clearPrivateKey: false,
  sessionTimeout: '',
};

/**
 * Единый диалог создания/правки подключения (SSH и RDP, v1.11.0):
 * общие поля + kind-специфика (ssh — приватный ключ, rdp — домен).
 * Пароль можно подставить из справочника паролей (pwOptions — записи
 * с расшифрованными паролями владельца, грузит родительский список).
 *
 * props: open, onClose, onSaved, kind ('ssh'|'rdp'), row (или null —
 * создание), pwOptions.
 */
export default function ConnectionDialog({ open, onClose, onSaved, kind, row, pwOptions = [] }) {
  const isSsh = kind === 'ssh';
  const [form, setForm] = useState(emptyForm);
  const [showPass, setShowPass] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!open) return;
    setError('');
    setShowPass(false);
    setForm(row ? {
      name: row.name,
      host: row.host,
      port: row.port,
      login: row.login ?? '',
      domain: row.domain ?? '',
      // Секреты с сервера не приходят (hidden) — пусто = «не менять»
      password: '',
      privateKey: null,
      keyPassphrase: '',
      clearPassword: false,
      clearPrivateKey: false,
      note: row.note ?? '',
      sessionTimeout: row.session_timeout ?? '',
    } : { ...emptyForm, port: isSsh ? 22 : 3389 });
  }, [open, row, isSsh]);

  const save = async () => {
    if (!form.name.trim() || !form.host.trim() || !form.login.trim()) return;
    setSaving(true);
    setError('');
    try {
      const payload = {
        name: form.name.trim(),
        host: form.host.trim(),
        port: Number(form.port) || (isSsh ? 22 : 3389),
        login: form.login.trim(),
        note: form.note.trim() || null,
        // Пусто/0 — сессия умирает с вкладкой (прежнее поведение)
        session_timeout: Number(form.sessionTimeout) > 0 ? Number(form.sessionTimeout) : null,
      };
      if (!isSsh) payload.domain = form.domain.trim() || null;
      if (form.password) payload.password = form.password;
      if (isSsh && form.privateKey) payload.private_key = form.privateKey;
      if (isSsh && form.keyPassphrase) payload.key_passphrase = form.keyPassphrase;
      if (form.clearPassword) payload.clear_password = true;
      if (isSsh && form.clearPrivateKey) payload.clear_private_key = true;
      if (row) await client.put(`/api/${kind}-connections/${row.id}`, payload);
      else await client.post(`/api/${kind}-connections`, payload);
      onSaved();
    } catch {
      setError('Не удалось сохранить подключение');
    } finally {
      setSaving(false);
    }
  };

  return (
    <AppDialog open={open} onClose={onClose} maxWidth="xs" fullWidth>
      <DialogTitle>
        {row ? 'Изменить подключение' : 'Новое подключение'} ({isSsh ? 'SSH' : 'RDP'})
      </DialogTitle>
      <DialogContent sx={{ display: 'flex', flexDirection: 'column', gap: 2, pt: 2 }}>
        {error && <Typography color="error" variant="body2">{error}</Typography>}
        <TextField
          autoFocus
          label="Название"
          value={form.name}
          onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))}
          fullWidth
        />
        <TextField
          label="Хост"
          placeholder={isSsh ? '192.168.1.10 или example.com' : '192.168.1.50 или win-pc.local'}
          value={form.host}
          onChange={(e) => setForm((f) => ({ ...f, host: e.target.value }))}
          fullWidth
        />
        <TextField
          label="Порт"
          type="number"
          value={form.port ?? ''}
          onChange={(e) => setForm((f) => ({ ...f, port: e.target.value }))}
          slotProps={{ htmlInput: { min: 1, max: 65535 } }}
        />
        {!isSsh && (
          <TextField
            label="Домен"
            placeholder="CORP — необязательно"
            value={form.domain}
            onChange={(e) => setForm((f) => ({ ...f, domain: e.target.value }))}
            fullWidth
          />
        )}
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
          helperText={row?.has_password && !form.clearPassword
            ? 'Пароль сохранён — пусто оставит как есть'
            : (isSsh
                ? 'Хранится зашифрованным; можно оставить пустым — спросим при подключении'
                : 'Хранится зашифрованным; без пароля спросим при подключении')}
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
        {row?.has_password && !form.clearPassword && !form.password && (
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

        {isSsh && (
          <>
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
                if (file.size > 16000) { setError('Файл ключа слишком большой'); return; }
                const reader = new FileReader();
                reader.onload = () => {
                  const text = String(reader.result ?? '');
                  if (!text.includes('PRIVATE KEY')) {
                    setError('Это не похоже на приватный ключ (нет PEM-оглавления)');
                    return;
                  }
                  setError('');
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
            ) : row?.has_private_key && !form.clearPrivateKey ? (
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
            {(form.privateKey || (row?.has_private_key && !form.clearPrivateKey)) && (
              <TextField
                label="Парольная фраза ключа"
                type={showPass ? 'text' : 'password'}
                value={form.keyPassphrase}
                onChange={(e) => setForm((f) => ({ ...f, keyPassphrase: e.target.value }))}
                helperText={row ? 'Пусто — оставить прежнюю; если ключ без фразы — оставьте пустым' : 'Если ключ без фразы — оставьте пустым'}
                fullWidth
              />
            )}
          </>
        )}

        <TextField
          label="Держать сессию, минут"
          type="number"
          value={form.sessionTimeout}
          onChange={(e) => setForm((f) => ({ ...f, sessionTimeout: e.target.value }))}
          helperText="Пусто/0 — сессия закрывается с вкладкой. Например 60: закрыли браузер и вернулись в течение часа — подключение живое, продолжаете с того же места"
          slotProps={{ htmlInput: { min: 0, max: 10080 } }}
          fullWidth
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
        <Button onClick={onClose}>Отмена</Button>
        <Button
          variant="contained"
          disabled={saving || !form.name.trim() || !form.host.trim() || !form.login.trim()}
          onClick={save}
        >
          Сохранить
        </Button>
      </DialogActions>
    </AppDialog>
  );
}
