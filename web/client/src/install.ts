// Installing the game as an app (MRK-51, spiralnet.io build): Android and desktop Chrome offer
// an install prompt the page can trigger; iPhone and iPad install from Safari's Share menu.

interface PromptEvent extends Event {
  prompt(): Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
}

let deferred: PromptEvent | null = null;
const listeners: (() => void)[] = [];

export function watchInstall(): void {
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferred = e as PromptEvent;
    for (const f of listeners) f();
  });
  window.addEventListener('appinstalled', () => {
    deferred = null;
    for (const f of listeners) f();
  });
}

export const install = {
  installed(): boolean {
    return matchMedia('(display-mode: standalone)').matches || matchMedia('(display-mode: fullscreen)').matches ||
      (navigator as unknown as { standalone?: boolean }).standalone === true;
  },
  canPrompt(): boolean {
    return deferred !== null;
  },
  ios(): boolean {
    return /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  },
  async prompt(): Promise<boolean> {
    if (!deferred) return false;
    const d = deferred;
    deferred = null;
    await d.prompt();
    return (await d.userChoice).outcome === 'accepted';
  },
  onChange(f: () => void): void {
    listeners.push(f);
  },
};

// The service worker keeps the page, the simulation and the map for fast, offline starts.
export function registerWorker(): void {
  if (!('serviceWorker' in navigator)) return;
  navigator.serviceWorker.register('./sw.js').catch(() => {
    // Not fatal: the game still runs, it just loads from the network each time.
  });
}
