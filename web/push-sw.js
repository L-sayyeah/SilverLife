/* global self, URL */
/* No offline caching of conversations or private records. */
const validId = (value) => typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value);
self.addEventListener("push", (event) => {
  event.waitUntil(
    (async () => {
      let data;
      try {
        data = event.data?.json();
      } catch {
        return;
      }
      if (!validId(data?.notificationId) || !validId(data?.subscriptionId)) return;
      await self.registration.showNotification("SilverLife 日程提醒", {
        body: "您有一条日程提醒，打开后查看。",
        tag: `silverlife:${data.notificationId}`,
        data: { id: data.notificationId, deviceId: data.subscriptionId },
        renotify: false,
      });
      for (const client of await self.clients.matchAll({ type: "window" }))
        client.postMessage({ type: "reminder" });
    })(),
  );
});
self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const data = event.notification.data;
  if (!validId(data?.id) || !validId(data?.deviceId)) return;
  event.waitUntil(
    (async () => {
      const clients = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      const client = clients.find((c) => new URL(c.url).origin === self.location.origin);
      if (client) {
        await client.focus();
        client.postMessage({ type: "open-reminder", ...data });
      } else
        await self.clients.openWindow(
          `/#notification=${encodeURIComponent(data.id)}&device=${encodeURIComponent(data.deviceId)}`,
        );
    })(),
  );
});
