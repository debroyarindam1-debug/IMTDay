// Minimal service worker: makes the page installable. Data is always fetched live from the server (no offline copy of schedules).
self.addEventListener("install",function(){self.skipWaiting()});self.addEventListener("activate",function(e){e.waitUntil(self.clients.claim())});self.addEventListener("fetch",function(){});
