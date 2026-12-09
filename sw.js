// The app's own files are kept on the phone, so it opens at once (also with no
// signal: it then shows the last numbers it saw). The shop numbers themselves always
// come fresh from the cloud: requests to other addresses are not touched here.
const CACHE = "gpos-phone-v7"
const FILES = ["./", "./index.html", "./app.js", "./logic.js", "./bills.js", "./app.css", "./manifest.webmanifest", "./icon-192.png", "./icon-512.png"]

self.addEventListener("install", (e) => {
	e.waitUntil(caches.open(CACHE).then((c) => c.addAll(FILES)).then(() => self.skipWaiting()))
})

self.addEventListener("activate", (e) => {
	e.waitUntil(
		caches
			.keys()
			.then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
			.then(() => self.clients.claim())
	)
})

// the app's files: fresh from the web when there is signal, else the kept copy
self.addEventListener("fetch", (e) => {
	const url = new URL(e.request.url)
	if (e.request.method !== "GET" || url.origin !== self.location.origin) return
	e.respondWith(
		fetch(e.request)
			.then((res) => {
				if (res.ok) {
					const copy = res.clone()
					caches.open(CACHE).then((c) => c.put(e.request, copy))
				}
				return res
			})
			.catch(() => caches.match(e.request, { ignoreSearch: true }).then((r) => r || caches.match("./index.html")))
	)
})
