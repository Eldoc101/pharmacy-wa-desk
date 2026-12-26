'use strict';

let loadingDevicePush = false;

async function initDevicePush() {
  if (!isSecureContext || !('serviceWorker' in navigator) ||
      !('PushManager' in window) || !('Notification' in window)) return;
  const toggle = byId('device-push');
  if (!toggle.hidden || loadingDevicePush) return;
  loadingDevicePush = true;
  try {
    const { publicKey } = await request('/push/config');
    if (!publicKey) return;
    const applicationServerKey = Uint8Array.from(atob(publicKey.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
    const registration = await navigator.serviceWorker.ready;
    const manager = registration.pushManager;
    let subscription = await manager.getSubscription();
    let enabled = Boolean(subscription &&
      (await request('/push/status', { endpoint: subscription.endpoint })).enabled);
    toggle.setAttribute('aria-checked', String(enabled));
    toggle.hidden = false;

    toggle.addEventListener('click', async () => {
      toggle.disabled = true;
      feedback('push-error', '');
      try {
        if (enabled) {
          await request('/push/unsubscribe', { endpoint: subscription.endpoint });
          enabled = false;
          await subscription.unsubscribe().catch(() => false);
          subscription = await manager.getSubscription();
        } else {
          if (await Notification.requestPermission() !== 'granted') throw new Error('Permission denied');
          const existingKey = subscription?.options.applicationServerKey;
          if (subscription && (!existingKey ||
              !new Uint8Array(existingKey).every((byte, index) => byte === applicationServerKey[index]) ||
              existingKey.byteLength !== applicationServerKey.length)) {
            await subscription.unsubscribe();
            subscription = null;
          }
          subscription ??= await manager.subscribe({ userVisibleOnly: true, applicationServerKey });
          await request('/push/subscribe', subscription.toJSON());
          enabled = true;
        }
      } catch (error) {
        feedback('push-error', error.status ? error.message :
          (Notification.permission === 'denied' ? 'اسمح بالتنبيهات من إعدادات المتصفح وحاول تاني.' : 'تعذّر تغيير إعداد التنبيهات. حاول تاني.'));
      } finally {
        toggle.setAttribute('aria-checked', String(enabled));
        toggle.disabled = false;
      }
    });
  } catch {
    // A cached board can start offline. Recheck configuration once the server responds.
  } finally {
    loadingDevicePush = false;
  }
}

addEventListener('pharmacy-online', initDevicePush);
initDevicePush();
