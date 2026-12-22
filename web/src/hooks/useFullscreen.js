import { useCallback, useEffect, useState } from 'react';

/**
 * Полноэкранный режим элемента по Fullscreen API (v1.11.9) — как у
 * видеоплеера: элемент отрывается от страницы и занимает весь экран
 * устройства поверх всего (шапка браузера/сайдбар приложения скрыты).
 * Выход — повторное нажатие или Esc (на десктопе).
 *
 * ВАЖНО: на iPhone Safari Fullscreen API для произвольных элементов
 * не поддержан (только <video>) — там supported=false, кнопку не
 * показываем вовсе, чтобы не было мёртвого контрола.
 *
 * @param {import('react').RefObject<HTMLElement>} targetRef — ref
 *   контейнера, который уходит в fullscreen.
 * @returns {{supported: boolean, isFullscreen: boolean, toggle: Function}}
 */
export default function useFullscreen(targetRef) {
  const [isFullscreen, setIsFullscreen] = useState(false);

  // Проверка поддержки — на iPhone document.fullscreenEnabled=false,
  // а сам метод отсутствует или молча отклоняет запрос
  const supported = typeof document !== 'undefined'
    && document.fullscreenEnabled
    && typeof Element !== 'undefined'
    && Boolean(Element.prototype.requestFullscreen);

  useEffect(() => {
    const onChange = () => setIsFullscreen(Boolean(document.fullscreenElement));
    document.addEventListener('fullscreenchange', onChange);
    return () => document.removeEventListener('fullscreenchange', onChange);
  }, []);

  const toggle = useCallback(() => {
    if (document.fullscreenElement) {
      document.exitFullscreen().catch(() => {});
      return;
    }
    const el = targetRef.current;
    if (el && el.requestFullscreen) {
      el.requestFullscreen().catch(() => {});
    }
  }, [targetRef]);

  return { supported, isFullscreen, toggle };
}
