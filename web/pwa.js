'use strict';

const offlineBanner = document.getElementById('offline');
const offlineBanners = offlineBanner ? [offlineBanner] : [];
let checkingServer = false;

function serverReachable(reachable) {
  const recovered = reachable && !offlineBanner.hidden;
  for (const banner of offlineBanners) banner.hidden = reachable;
  if (recovered) dispatchEvent(new Event('pharmacy-online'));
}

async function checkServer() {
  if (!offlineBanner || checkingServer) return;
  if (!navigator.onLine) {
    serverReachable(false);
    return;
  }
  checkingServer = true;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 4000);
  try {
    const response = await fetch('/connection', { method: 'HEAD', cache: 'no-store', signal: controller.signal });
    serverReachable(response.status === 204 && navigator.onLine);
  } catch {
    serverReachable(false);
  } finally {
    clearTimeout(timeout);
    checkingServer = false;
  }
}

if (offlineBanner) {
  for (const header of document.querySelectorAll('dialog > header, dialog > .ticket-header')) {
    const banner = offlineBanner.cloneNode(true);
    banner.removeAttribute('id');
    header.after(banner);
    offlineBanners.push(banner);
  }
  addEventListener('offline', () => serverReachable(false));
  addEventListener('online', checkServer);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) checkServer();
  });
  checkServer();
  setInterval(checkServer, 15_000);
}

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('/sw.js').then(() => {
    if (document.body.hasAttribute('data-board-shell')) {
      const warm = () => navigator.serviceWorker.controller?.postMessage('warm-board-shell');
      if (navigator.serviceWorker.controller) warm();
      else navigator.serviceWorker.addEventListener('controllerchange', warm, { once: true });
    }
  }).catch(() => {});

  const logoutForm = document.querySelector('form[action="/logout"]');
  if (logoutForm && 'PushManager' in window) {
    logoutForm.addEventListener('submit', async event => {
      event.preventDefault();
      logoutForm.querySelector('button').disabled = true;
      try {
        const registration = await navigator.serviceWorker.getRegistration();
        const subscription = await registration?.pushManager.getSubscription();
        if (subscription) {
          const endpoint = document.createElement('input');
          endpoint.type = 'hidden';
          endpoint.name = 'pushEndpoint';
          endpoint.value = subscription.endpoint;
          logoutForm.append(endpoint);
        }
      } catch {}
      logoutForm.submit();
    });
  }
}
