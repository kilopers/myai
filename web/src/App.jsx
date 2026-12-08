import { CircularProgress, Box } from '@mui/material';
import { Navigate, Route, Routes } from 'react-router-dom';
import { useAuth } from './context/AuthContext';
import Layout from './components/Layout';
import LoginPage from './pages/LoginPage';
import InviteRegisterPage from './pages/InviteRegisterPage';
import GalleryPage from './pages/GalleryPage';
import FilesPage from './pages/FilesPage';
import TrashPage from './pages/TrashPage';
import ReleasesPage from './pages/ReleasesPage';
import StoragePage from './pages/StoragePage';
import PasswordsPage from './pages/PasswordsPage';
import BoardsPage from './pages/BoardsPage';
import BoardPage from './pages/BoardPage';
import SettingsPage from './pages/SettingsPage';
import AdminPage from './pages/AdminPage';
import ChangePasswordPage from './pages/ChangePasswordPage';
import ShareFilePage from './pages/ShareFilePage';
import ShareFolderPage from './pages/ShareFolderPage';
import ShareShotPage from './pages/ShareShotPage';
import PublicBoardPage from './pages/PublicBoardPage';
import PublicPasswordPage from './pages/PublicPasswordPage';
import NotesPage from './pages/NotesPage';
import ConnectionsPage from './pages/ConnectionsPage';
import TerminalPage from './pages/TerminalPage';
import RdpDesktopPage from './pages/RdpDesktopPage';

function Protected({ children, adminOnly = false, allowPasswordChange = false }) {
  const { user, loading } = useAuth();

  if (loading) {
    return (
      <Box sx={{ display: 'flex', justifyContent: 'center', mt: 8 }}>
        <CircularProgress />
      </Box>
    );
  }

  if (!user) return <Navigate to="/login" replace />;
  if (!allowPasswordChange && user.must_change_password) {
    return <Navigate to="/change-password" replace />;
  }
  if (adminOnly && !user.is_admin) return <Navigate to="/" replace />;

  return children;
}

/**
 * Корень «/»: на старте сессии (флаг в sessionStorage, живёт до
 * закрытия вкладки) возвращает пользователя на последний открытый
 * URL — Layout пишет его в localStorage при каждой навигации.
 */
function HomeGate() {
  const fresh = !sessionStorage.getItem('myai:session');
  sessionStorage.setItem('myai:session', '1');
  const lastUrl = localStorage.getItem('myai:last-url');
  if (fresh && lastUrl && lastUrl.split('?')[0] !== '/') {
    return <Navigate to={lastUrl} replace />;
  }
  return <GalleryPage />;
}

export default function App() {
  return (
    <Routes>
      <Route path="/login" element={<LoginPage />} />
      <Route path="/invite/:token" element={<InviteRegisterPage />} />
      {/* Публичные страницы шаринга — без авторизации и без меню */}
      <Route path="/share/f/:token" element={<ShareFilePage />} />
      <Route path="/share/d/:token" element={<ShareFolderPage />} />
      <Route path="/share/d/:token/file/:uuid" element={<ShareFilePage />} />
      <Route path="/share/i/:uuid" element={<ShareShotPage />} />
      {/* Гостевой просмотр доски по уникальной ссылке — без меню */}
      <Route path="/b/:token" element={<PublicBoardPage />} />
      {/* Гостевая карточка записи пароля по временной ссылке */}
      <Route path="/p/:token" element={<PublicPasswordPage />} />
      <Route
        path="/change-password"
        element={
          <Protected allowPasswordChange>
            <ChangePasswordPage />
          </Protected>
        }
      />
      <Route
        element={
          <Protected>
            <Layout />
          </Protected>
        }
      >
        <Route path="/" element={<HomeGate />} />
        <Route path="/files" element={<FilesPage />} />
        <Route path="/trash" element={<TrashPage />} />
        <Route path="/releases" element={<ReleasesPage />} />
        <Route path="/storage" element={<StoragePage />} />
        <Route path="/passwords" element={<PasswordsPage />} />
        <Route path="/notes" element={<NotesPage />} />
        <Route path="/connections" element={<ConnectionsPage />} />
        <Route path="/connections/:id/terminal" element={<TerminalPage />} />
        <Route path="/connections/rdp/:id" element={<RdpDesktopPage />} />
        <Route path="/boards" element={<BoardsPage />} />
        <Route path="/boards/:id" element={<BoardPage />} />
        <Route path="/settings" element={<SettingsPage />} />
        <Route
          path="/admin"
          element={
            <Protected adminOnly>
              <AdminPage />
            </Protected>
          }
        />
      </Route>
      <Route path="*" element={<Navigate to="/" replace />} />
    </Routes>
  );
}
