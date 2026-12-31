// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import swSource from '../../public/sw.js?raw';
import { registerServiceWorker, type ServiceWorkerContainerLike } from './serviceWorker';

function makeContainer(initialController: unknown) {
  const listeners: Array<() => void> = [];
  const register = vi.fn(async () => ({}));
  const container: ServiceWorkerContainerLike = {
    controller: initialController,
    addEventListener(type, listener) {
      if (type === 'controllerchange') listeners.push(listener);
    },
    register,
  };
  return {
    container,
    register,
    fireControllerChange() {
      for (const listener of listeners) listener();
    },
  };
}

describe('service worker registration and update reloads', () => {
  it('does not reload on first install (hadController === false), then reloads on a later update', () => {
    const { container, register, fireControllerChange } = makeContainer(null);
    const reload = vi.fn();

    registerServiceWorker({ container, reload, isDesktop: false });

    expect(register).toHaveBeenCalledWith('/sw.js');

    // First install: clients.claim() fires controllerchange, but the page was just loaded fresh.
    fireControllerChange();
    expect(reload).not.toHaveBeenCalled();

    // A genuine update arrives later while the same tab is still open: now reload once.
    fireControllerChange();
    expect(reload).toHaveBeenCalledTimes(1);

    // Duplicate controllerchange events never reload twice.
    fireControllerChange();
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('reloads once on genuine update when the page already had a controller', () => {
    const { container, register, fireControllerChange } = makeContainer({ scriptURL: '/sw.js' });
    const reload = vi.fn();

    registerServiceWorker({ container, reload, isDesktop: false });

    expect(register).toHaveBeenCalledWith('/sw.js');
    fireControllerChange();
    expect(reload).toHaveBeenCalledTimes(1);

    fireControllerChange();
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('skips registration inside the native desktop app', () => {
    const { container, register, fireControllerChange } = makeContainer({ scriptURL: '/sw.js' });
    const reload = vi.fn();

    registerServiceWorker({ container, reload, isDesktop: true });

    expect(register).not.toHaveBeenCalled();
    fireControllerChange();
    expect(reload).not.toHaveBeenCalled();
  });

  it('skips registration in forced static Preview builds so subpath demos never install a worker', () => {
    const { container, register, fireControllerChange } = makeContainer(null);
    const reload = vi.fn();

    vi.stubEnv('VITE_IRIS_FORCE_PREVIEW', '1');
    try {
      registerServiceWorker({ container, reload, isDesktop: false });
      expect(register).not.toHaveBeenCalled();
      fireControllerChange();
      expect(reload).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('claims windows in public/sw.js without forcing client.navigate reloads on first install', () => {
    expect(swSource).toContain('self.clients.claim()');
    expect(swSource).not.toContain('client.navigate');
  });
});
