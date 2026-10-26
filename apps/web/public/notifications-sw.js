/* External previews contain no business values, source IDs or private context. */
self.addEventListener('push',event=>{
  event.waitUntil(self.registration.showNotification('Business Management update',{
    body:'Sign in to review your notifications.',tag:'business-management-update'
  }));
});
self.addEventListener('notificationclick',event=>{
  event.notification.close();
  event.waitUntil(self.clients.openWindow('/notifications'));
});
