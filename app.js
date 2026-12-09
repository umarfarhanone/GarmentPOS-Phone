// Garment POS Online - owner's phone. Reads the summary the shop computers put in the
// shop's Supabase cloud (table gpos_summary). This app only ever reads.
//
// Setup: the shop computer (Settings > Cloud sync > Owner's phone) shows a link / QR
// code: <this page>#c=<cloud address + public key>. The part after '#' stays on the
// phone. Then: sign in once with the shop's cloud login (the same one as the shop
// computers); the phone stays signed in.
import * as L from "./logic.js"
import * as B from "./bills.js"

const CFG_KEY = "gpos_phone_cfg"
const SESSION_KEY = "gpos_phone_session"
const LAST_KEY = "gpos_phone_last"
const REFRESH_MS = 60 * 1000

const $ = (sel, root = document) => root.querySelector(sel)
const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c])
const box = (area) => ({
	get(k) {
		try {
			return JSON.parse(area().getItem(k) || "null")
		} catch (_) {
			return null
		}
	},
	set(k, v) {
		try {
			if (v == null) area().removeItem(k)
			else area().setItem(k, JSON.stringify(v))
		} catch (_) {}
	},
})
const store = box(() => localStorage) // kept on the phone
const temp = box(() => sessionStorage) // gone when the app is closed

// "Remember me": the sign-in (and the last numbers) are kept on the phone; without
// it they last until the app is closed, and the next time it asks again.
const signedIn = {
	load: () => store.get(SESSION_KEY) || temp.get(SESSION_KEY),
	save(s) {
		const keepIt = !s || s.remember !== false
		;(keepIt ? store : temp).set(SESSION_KEY, s)
		;(keepIt ? temp : store).set(SESSION_KEY, null)
	},
	last: () => (session && session.remember === false ? temp : store),
}

// ---------------------------------------------------------------- the shop's cloud
function configFromLink() {
	const m = /[#&]c=([A-Za-z0-9_-]+)/.exec(location.hash || "")
	if (!m) return null
	try {
		const json = atob(m[1].replace(/-/g, "+").replace(/_/g, "/"))
		const c = JSON.parse(json)
		// the shop's Supabase (https); http only for a test on this computer
		if (c && /^(https:\/\/[^/]+|http:\/\/(localhost|127\.0\.0\.1)(:\d+)?)$/.test(c.u) && c.k) return { u: c.u, k: c.k }
	} catch (_) {}
	return null
}

let cfg = configFromLink() || store.get(CFG_KEY)
if (cfg) store.set(CFG_KEY, cfg)
let session = signedIn.load()

class CloudError extends Error {
	constructor(message, status) {
		super(message)
		this.status = status
	}
}

async function call(path, { method = "GET", body, auth = true } = {}) {
	const headers = { apikey: cfg.k, "Content-Type": "application/json" }
	if (auth) headers.Authorization = `Bearer ${await token()}`
	let res
	try {
		res = await fetch(cfg.u + path, { method, headers, body: body ? JSON.stringify(body) : undefined, cache: "no-store" })
	} catch (_) {
		throw new CloudError("No internet", 0)
	}
	const text = await res.text()
	let json = null
	try {
		json = text ? JSON.parse(text) : null
	} catch (_) {}
	if (!res.ok) throw new CloudError((json && (json.error_description || json.msg || json.message)) || `Error ${res.status}`, res.status)
	return json
}

function keep(json, remember = session ? session.remember !== false : true) {
	session = {
		access: json.access_token,
		refresh: json.refresh_token,
		until: Date.now() + Number(json.expires_in || 3600) * 1000,
		email: json.user && json.user.email,
		remember,
	}
	signedIn.save(session)
}

function forget() {
	session = null
	store.set(SESSION_KEY, null)
	temp.set(SESSION_KEY, null)
	store.set(LAST_KEY, null)
	temp.set(LAST_KEY, null)
}

async function token() {
	if (!session || !session.refresh) throw new CloudError("Sign in", 401)
	if (Date.now() > session.until - 60000) {
		try {
			keep(await call("/auth/v1/token?grant_type=refresh_token", { method: "POST", body: { refresh_token: session.refresh }, auth: false }))
		} catch (err) {
			if (err.status === 400 || err.status === 401) {
				const email = session && session.email
				forget()
				session = email ? { email } : null // keeps the email in the box
				throw new CloudError("Sign in again", 401)
			}
			throw err
		}
	}
	return session.access
}

async function signIn(email, password, remember = true) {
	try {
		keep(await call("/auth/v1/token?grant_type=password", { method: "POST", body: { email, password }, auth: false }), remember)
		store.set("gpos_phone_email", email) // to fill the box next time
	} catch (err) {
		if (err.status === 400) throw new Error("Wrong email or password")
		throw err
	}
}

// ---------------------------------------------------------------- what is shown
const ui = {
	shop: store.get("gpos_phone_shop") || "all",
	tab: "today",
	range: "today",
	from: null,
	to: null,
	query: "",
	filter: "in",
	limit: 60,
	open: new Set(),
	summary: null,
	offline: false,
	loading: false,
	error: "",
}

const SHOP_LABEL = { all: "Both shops", A: "Shop 1", B: "Shop 2" }

async function load({ quiet = false } = {}) {
	if (ui.loading) return
	ui.loading = true
	if (!quiet) paint()
	try {
		const rows = await call("/rest/v1/gpos_summary?select=code,data,updated_at,seen_at")
		const s = L.pickSummary(rows, { today: localToday() })
		ui.summary = s
		ui.offline = false
		ui.error = s ? "" : "No numbers yet. They appear about a minute after a shop computer with version 1.0.3 or newer is on and connected."
		if (s) signedIn.last().set(LAST_KEY, s)
	} catch (err) {
		if (err.status === 401) {
			ui.loading = false
			return paintLogin(err.message === "Sign in" ? "" : err.message)
		}
		if (/gpos_summary|schema cache|relation/i.test(err.message)) {
			ui.error = "The cloud is not ready for the phone yet: run cloud/supabase-setup.sql again in Supabase."
		} else {
			ui.summary = ui.summary || signedIn.last().get(LAST_KEY)
			if (ui.summary && ui.summary.data) ui.summary.data.today = localToday()
			ui.offline = true
		}
	} finally {
		ui.loading = false
	}
	paint()
}

// ---------------------------------------------------------------- screens
const app = () => $("#app")

/** The shops' name the phone saw last ("ZYYN STORE"), else the program's name. */
function lastTitle() {
	const last = store.get(LAST_KEY)
	return (last && last.data && last.data.title) || "ZYYN STORE"
}

function paintNoLink() {
	app().innerHTML = `
		<div class="center-card">
			${themeButton("theme-corner")}
			<div class="logo">${ICON}</div>
			<h1>ZYYN STORE</h1>
			<p class="muted">Open this app with the link from your shop computer:</p>
			<p><b>Settings &gt; Cloud sync &gt; Owner's phone</b></p>
			<p class="muted small">Scan the QR code there with your phone's camera, or send the link to yourself.</p>
		</div>`
}

function paintLogin(message = "") {
	app().innerHTML = `
		<form class="center-card" id="login" autocomplete="on">
			${themeButton("theme-corner")}
			<div class="logo">${ICON}</div>
			<h1>${esc(lastTitle())}</h1>
			<p class="muted">Sign in with your <b>shop's cloud login</b> (the same email and password as the shop computers).</p>
			<label>Email<input id="email" type="email" inputmode="email" autocomplete="username" value="${esc((session && session.email) || store.get("gpos_phone_email") || "")}" required></label>
			<label>Password<input id="password" type="password" autocomplete="current-password" required></label>
			<label class="check"><input id="remember" type="checkbox" checked> Remember me</label>
			<button class="btn" type="submit">Sign in</button>
			<p class="msg" id="msg">${esc(message)}</p>
		</form>`
	$("#login").addEventListener("submit", async (e) => {
		e.preventDefault()
		const btn = $("#login .btn")
		btn.disabled = true
		$("#msg").textContent = "Signing in…"
		try {
			await signIn($("#email").value.trim(), $("#password").value, $("#remember").checked)
			await load()
		} catch (err) {
			btn.disabled = false
			$("#msg").textContent = err.message
		}
	})
}

function header(s) {
	const d = s && s.data
	// "ZYYN STORE", with (A) / (B) while one shop is shown
	// the store is ZYYN STORE (a shop computer not yet updated still sends its old shop name)
	const base = (d && d.title) || "ZYYN STORE"
	const name = ui.shop === "A" || ui.shop === "B" ? `${base} (${ui.shop})` : base
	const seen = (code) => {
		const iso = s && s.seen[code]
		if (!iso) return `<span><span class="dot off"></span>${SHOP_LABEL[code]}: no data</span>`
		const fresh = Date.now() - Date.parse(iso) < 10 * 60 * 1000
		return `<span><span class="dot ${fresh ? "on" : "off"}"></span>${SHOP_LABEL[code]} ${fresh ? "online" : "seen " + L.ago(iso)}</span>`
	}
	return `
		<header class="top">
			<div class="top-row">
				<div class="brand"><div class="logo sm">${ICON}</div><div><div class="name">${esc(name)}</div>
				<div class="sub">${ui.offline ? "Offline: last saved numbers" : s ? "Updated " + esc(L.ago(s.updated_at)) : ui.loading ? "Loading…" : ""}</div></div></div>
				<div class="top-actions">
					${themeButton("icon-btn")}
					<button class="icon-btn" data-act="refresh" aria-label="Refresh">${ui.loading ? SPIN : REFRESH}</button>
				</div>
			</div>
			${s ? `<div class="seen">${seen("A")}${d.shops && d.shops.B ? seen("B") : ""}</div>` : ""}
			<div class="seg">${["all", "A", "B"].map((k) => `<button class="${ui.shop === k ? "on" : ""}" data-shop="${k}">${SHOP_LABEL[k]}</button>`).join("")}</div>
		</header>`
}

// ---------------------------------------------------------------- light / dark
const THEME_KEY = "gpos_phone_theme"
const isDark = () => document.documentElement.dataset.theme === "dark"
function themeButton(cls) {
	return `<button type="button" class="${cls}" data-act="theme" aria-label="${isDark() ? "Light mode" : "Dark mode"}">${isDark() ? I_SUN : I_MOON}</button>`
}
function toggleTheme() {
	const next = isDark() ? "light" : "dark"
	document.documentElement.dataset.theme = next
	try { localStorage.setItem(THEME_KEY, next) } catch (_) {}
	const meta = document.querySelector('meta[name="theme-color"]')
	if (meta) meta.content = next === "dark" ? "#3730a3" : "#4f46e5"
}

function tabs() {
	const t = [
		["today", "Today", I_TODAY],
		["stock", "Stock", I_STOCK],
		["bills", "Bills", I_BILLS],
		["reports", "Reports", I_REPORT],
	]
	return `<nav class="tabs">${t.map(([k, label, icon]) => `<button class="${ui.tab === k ? "on" : ""}" data-tab="${k}">${icon}<span>${label}</span></button>`).join("")}</nav>`
}

function stat(label, value, extra = "", tone = "") {
	return `<div class="stat ${tone}"><div class="label">${label}</div><div class="value">${value}</div>${extra ? `<div class="extra">${extra}</div>` : ""}</div>`
}

function bars(days, key = "sales") {
	if (!days.length) return ""
	const max = Math.max(1, ...days.map((d) => Math.max(0, d[key])))
	const w = 100 / days.length
	const rects = days
		.map((d, i) => {
			const h = Math.max(0, d[key]) / max
			return `<rect x="${i * w + w * 0.15}" y="${(1 - h) * 56}" width="${w * 0.7}" height="${h * 56 + 0.5}" rx="1"><title>${esc(L.niceDate(d.date))}: ${esc(L.money(d[key]))}</title></rect>`
		})
		.join("")
	const first = days[0].date
	const last = days[days.length - 1].date
	return `<div class="chart"><svg viewBox="0 0 100 57" preserveAspectRatio="none">${rects}</svg>
		<div class="chart-x"><span>${esc(L.niceDate(first))}</span><span>${esc(L.niceDate(last))}</span></div></div>`
}

function figures(t, { salaries = false } = {}) {
	return `
		<div class="grid">
			${stat("Sales", L.money(t.sales), `${L.num(t.bills)} bill${t.bills === 1 ? "" : "s"} · ${L.num(t.pieces)} pcs`, "hero")}
			${stat(t.profit >= 0 ? "Profit" : "Loss", L.money(Math.abs(t.profit)), t.sales > 0 ? `${t.margin.toFixed(1)}% of sales` : "", t.profit >= 0 ? "good big" : "bad big")}
			${stat("Cost of goods sold", L.money(t.cost))}
			${stat("Cash taken", L.money(t.cash))}
			${stat("Returns", L.money(t.return_amount), `${L.num(t.returns)} return${t.returns === 1 ? "" : "s"}`)}
			${salaries ? stat("Salaries paid", L.money(t.salaries), "both shops") : ""}
		</div>
		${salaries && t.salaries ? `<div class="line"><span>Profit after salaries</span><b class="${t.after_salaries >= 0 ? "good" : "bad"}">${L.money(t.after_salaries)}</b></div>` : ""}`
}

function screenToday(d) {
	const today = d.today
	const t = L.totals(d, { from: today, to: today, shop: ui.shop })
	const y = L.totals(d, { from: L.addDays(today, -1), to: L.addDays(today, -1), shop: ui.shop })
	const week = L.totals(d, { from: L.addDays(today, -13), to: today, shop: ui.shop })
	const diff = y.sales > 0 ? ((t.sales - y.sales) / y.sales) * 100 : null
	const st = L.stockTotals(d, ui.shop)
	return `
		<section>
			<h2>${esc(L.niceDate(today))}${today !== localToday() ? ` <span class="pill warn">shops' last day</span>` : ""}</h2>
			${figures(t)}
			<div class="line"><span>Yesterday</span><b>${L.money(y.sales)}${diff == null ? "" : ` <span class="${diff >= 0 ? "good" : "bad"}">${diff >= 0 ? "▲" : "▼"} ${Math.abs(diff).toFixed(0)}%</span>`}</b></div>
		</section>
		<section>
			<h3>Sales, last 14 days</h3>
			${bars(week.byDay)}
		</section>
		<section>
			<h3>Stock now</h3>
			<div class="grid">
				${stat("Pieces", L.num(st.pieces))}
				${stat("Value at sale price", L.money(st.retail))}
				${stat("Value at cost", L.money(st.cost))}
				${stat("Running low", L.num((d.low || []).length), "sizes", (d.low || []).length ? "warn" : "")}
			</div>
		</section>
		${billList(L.billsFor(d, ui.shop).slice(0, 5), "Latest bills")}`
}

function screenStock(d) {
	const st = L.stockTotals(d, ui.shop)
	const list = L.stockList(d, { shop: ui.shop, query: ui.query, filter: ui.filter })
	const shown = list.slice(0, ui.limit)
	const both = false // one stock for both shops: no Shop 1 / Shop 2 columns
	return `
		<section>
			<div class="grid">
				${stat("Pieces", L.num(st.pieces), "", "big wide")}
				${stat("Value at sale price", L.money(st.retail))}
				${stat("Value at cost", L.money(st.cost))}
			</div>
			<input class="search" id="q" type="search" placeholder="Search code, name, colour, size" value="${esc(ui.query)}" autocomplete="off">
			<div class="chips">${[["in", "In stock"], ["all", "All"], ["out", "Sold out"]].map(([k, l]) => `<button class="${ui.filter === k ? "on" : ""}" data-filter="${k}">${l}</button>`).join("")}</div>
			<div class="muted small count">${L.num(list.length)} garment${list.length === 1 ? "" : "s"}</div>
		</section>
		<div class="list">
			${shown
				.map((g, i) => {
					const key = `s:${g.code}:${g.color}:${i}`
					const open = ui.open.has(key)
					return `<div class="item ${open ? "open" : ""}">
						<button class="item-head" data-open="${esc(key)}">
							<div class="item-main"><div class="title">${garment(g.code, g.color)}</div>
							<div class="muted small">${esc(g.description)} · ${esc(g.category)}</div></div>
							<div class="qty ${g.total > 0 ? "" : "zero"}">${L.num(g.total)}<span>pcs</span></div>
						</button>
						${open ? `<table class="sizes"><thead><tr><th>Size</th><th>Price</th>${both ? "<th>Shop 1</th><th>Shop 2</th>" : ""}<th>Pieces</th></tr></thead><tbody>
							${g.sizes.map((s) => `<tr class="${s.q > 0 ? "" : "zero"}"><td>${esc(s.size)}</td><td>${L.num(s.price)}</td>${both ? `<td>${L.num(s.qa)}</td><td>${L.num(s.qb)}</td>` : ""}<td><b>${L.num(s.q)}</b></td></tr>`).join("")}
						</tbody></table>` : ""}
					</div>`
				})
				.join("")}
		</div>
		${list.length > shown.length ? `<button class="btn ghost more" data-act="more">Show more (${L.num(list.length - shown.length)} left)</button>` : ""}`
}

/** A garment's name: its code, plus the colour when the code does not already end in it (KM1BLACK, not KM1BLACK BLACK). */
function garment(code, color) {
	const c = String(color || "").trim()
	const squash = (s) => String(s || "").toUpperCase().replace(/[^A-Z0-9]/g, "")
	if (!c || squash(code).endsWith(squash(c))) return esc(code)
	return `${esc(code)} <span class="muted">${esc(c)}</span>`
}

function billList(bills, title) {
	if (!bills.length) return `<section><h3>${title}</h3><p class="muted">No bills yet.</p></section>`
	return `<h3 class="list-title">${title}</h3><div class="list">
		${bills
			.map((b) => {
				const key = `b:${b.no}:${b.at}`
				const open = ui.open.has(key)
				const sign = b.type === "return" ? "−" : ""
				return `<div class="item ${open ? "open" : ""} ${b.void ? "void" : ""}">
					<button class="item-head" data-open="${esc(key)}">
						<div class="item-main"><div class="title">${esc(b.no)} ${b.type === "return" ? `<span class="pill">return</span>` : ""}${b.void ? `<span class="pill bad">void</span>` : ""}</div>
						<div class="muted small">${esc(L.billTime(b.at))} ·${esc(b.cashier || "")} · ${L.num(b.qty)} pcs</div></div>
						<div class="amount ${b.type === "return" ? "bad" : ""}">${sign}${L.money(b.total)}</div>
					</button>
					${open ? billDetail(b) : ""}
				</div>`
			})
			.join("")}
	</div>`
}

function billDetail(b) {
	return `<div class="bill">
		${b.lines.map(([code, desc, size, qty, amount]) => `<div class="bill-line"><span>${esc(qty)} × ${esc(code)} ${esc(size)}<br><span class="muted small">${esc(desc)}</span></span><b>${L.num(amount)}</b></div>`).join("")}
		${b.discount ? `<div class="bill-line"><span>Discount</span><b>−${L.num(b.discount)}</b></div>` : ""}
		<div class="bill-line total"><span>Total</span><b>${L.money(b.total)}</b></div>
		${b.pay.map(([m, a]) => `<div class="bill-line muted small"><span>Paid ${esc(m)}</span><span>${L.num(a)}</span></div>`).join("")}
	</div>`
}

// ---------------------------------------------------------------- all bills (read from the cloud)
const bills = {
	range: "latest",
	page: 1,
	from: null,
	to: null,
	query: "",
	list: null, // the bills loaded for `loaded`
	loaded: "", // which ask the list answers
	busy: false,
	error: "",
	limit: 100,
	details: new Map(), // bill id -> { lines, pay } | { error } | "loading"
	names: null, // cashier names by identity
}

function billAsk(d) {
	const today = (d && d.today) || localToday()
	const s = B.searchQuery(bills.query, ui.shop)
	if (bills.query.trim()) return s ? { key: `q|${s.query}`, search: s } : { key: "bad", bad: true }
	if (bills.range === "latest") return { key: `l|${ui.shop}`, latest: B.latestQuery({ shop: ui.shop, limit: 130 }) }
	const r = L.ranges(today)[bills.range]
	const from = r ? r.from : bills.from || today
	const to = r ? r.to : bills.to || today
	return { key: `r|${ui.shop}|${from}|${to}`, from, to }
}

async function loadBills({ force = false } = {}) {
	const ask = billAsk(ui.summary && ui.summary.data)
	if (ask.bad) {
		bills.list = []
		bills.loaded = ask.key
		bills.error = ""
		return paint()
	}
	if (!force && (bills.loaded === ask.key || bills.busy === ask.key)) return
	bills.busy = ask.key
	bills.error = ""
	paint()
	try {
		if (!bills.names) {
			const users = await call(B.USERS_QUERY)
			bills.names = new Map((users || []).map((u) => [`${u.origin}:${u.key}`, u.name || ""]))
		}
		let rows = []
		if (ask.search) {
			rows = (await call(ask.search.query)) || []
		} else if (ask.latest) {
			rows = (await call(ask.latest)) || []
		} else {
			for (let offset = 0; offset < 200000; offset += B.PAGE_SIZE) {
				const page = (await call(B.rangeQuery({ from: ask.from, to: ask.to, shop: ui.shop, offset }))) || []
				rows = rows.concat(page)
				if (page.length < B.PAGE_SIZE) break
			}
		}
		if (bills.busy !== ask.key) return // asked for something else meanwhile
		bills.list = rows.filter(B.isBill).map((r) => B.toBill(r, bills.names)).slice(0, ask.latest ? 100 : Infinity)
		if (bills.loaded !== ask.key) bills.page = 1 // a refresh keeps the page
		bills.loaded = ask.key
	} catch (err) {
		if (err.status === 401) {
			bills.busy = false
			return paintLogin(err.message === "Sign in" ? "" : err.message)
		}
		if (bills.busy === ask.key) bills.error = err.status === 0 ? "No internet: the bills need the internet." : `Could not load the bills (${err.message}).`
	} finally {
		if (bills.busy === ask.key) bills.busy = false
	}
	paint()
}

async function loadDetail(id) {
	if (bills.details.get(id) && bills.details.get(id) !== "loading" && !bills.details.get(id).error) return
	bills.details.set(id, "loading")
	paint()
	try {
		const [lines, pay] = await Promise.all([call(B.linesQuery(id)), call(B.paysQuery(id))])
		const vq = B.byIds("variants", (lines || []).map((l) => l.variant), B.VARIANT_COLS)
		const variants = vq ? (await call(vq)) || [] : []
		const pq = B.byIds("products", variants.map((v) => v.product), B.PRODUCT_COLS)
		const products = pq ? (await call(pq)) || [] : []
		bills.details.set(id, { lines: B.joinLines(lines || [], variants, products), pay: (pay || []).map((p) => [p.method, Number(p.amount) || 0]) })
	} catch (err) {
		bills.details.set(id, { error: err.status === 0 ? "No internet" : err.message })
	}
	paint()
}

function screenBills(d) {
	const ask = billAsk(d)
	const r = L.ranges((d && d.today) || localToday())
	const fresh = bills.loaded === ask.key && bills.list
	const list = fresh ? bills.list : []
	const t = B.sumUp(list)
	const pg = B.pageOf(list, bills.page)
	const shopNote = (s) => (s && s !== "all" ? ` · ${SHOP_LABEL[s]}` : " · Both shops")
	const title = ask.search
		? `Bill no. “${esc(bills.query.trim())}”${shopNote(ask.search.shop)}`
		: ask.latest
			? `Latest ${L.num(list.length || 100)} bills${shopNote(ui.shop)}`
			: `${esc(ask.from === ask.to ? L.niceDate(ask.from) : `${L.niceDate(ask.from)} – ${L.niceDate(ask.to)}`)}${shopNote(ui.shop)}`
	let body
	if (ask.bad) body = `<p class="muted pad">Type a bill number, for example 2335 or A-2335.</p>`
	else if (bills.error && !fresh) body = `<div class="notice">${esc(bills.error)}</div>`
	else if (!fresh) body = `<div class="loading">${SPIN}<span>Loading the bills…</span></div>`
	else if (!list.length) body = `<p class="muted pad">${ask.search ? "No bill with this number." : "No bills on these days."}</p>`
	else {
		body = `
			<div class="list-bar"><span>${L.num(pg.first)}–${L.num(pg.last)} of ${L.num(pg.total)}</span><span>Page ${pg.page} of ${pg.pages}</span></div>
			<div class="list">${pg.items.map(billRow).join("")}</div>
			${pager(pg)}`
	}
	const ranges = [["latest", "Latest"], ["today", "Today"], ["yesterday", "Yesterday"], ["month", "This month"], ["lastmonth", "Last month"], ["custom", "Dates…"]]
	return `
		<section>
			<input class="search" id="billq" type="search" inputmode="numeric" placeholder="Search bill number" value="${esc(bills.query)}" autocomplete="off">
			${bills.query.trim() ? "" : `<div class="range-grid">${ranges.map(([k, l]) => `<button class="${bills.range === k ? "on" : ""}" data-billrange="${k}">${l}</button>`).join("")}</div>
			${bills.range === "custom" ? `<div class="dates"><label>From<input type="date" id="bfrom" value="${esc(ask.from)}" max="${esc(localToday())}"></label><label>To<input type="date" id="bto" value="${esc(ask.to)}" max="${esc(localToday())}"></label></div>` : ""}`}
			<div class="sum-title">${title}</div>
			${fresh && list.length ? `<div class="bill-sum">
				<div class="label">Net sales <span>(sales − returns)</span></div>
				<div class="value">${L.money(t.net)}</div>
				<div class="bill-sum-row">
					<div><b>${L.num(t.bills)}</b><span>Bill${t.bills === 1 ? "" : "s"}</span></div>
					<div><b>${L.num(t.pieces)}</b><span>Pieces</span></div>
					<div><b>${L.money(t.returned)}</b><span>${L.num(t.returns)} return${t.returns === 1 ? "" : "s"}</span></div>
				</div>
				${t.voids ? `<div class="bill-sum-note">${L.num(t.voids)} voided bill${t.voids === 1 ? "" : "s"} not counted</div>` : ""}
			</div>` : ""}
		</section>
		${body}`
}

/** ‹ 1 2 3 … 10 ›  (10 bills a page) */
function pager(pg) {
	if (pg.pages <= 1) return ""
	const btn = (p, label, cls = "") => `<button class="${cls}" data-billpage="${p}" ${p < 1 || p > pg.pages ? "disabled" : ""} aria-label="Page ${p}">${label}</button>`
	return `<nav class="pager">
		${btn(pg.page - 1, "‹", "arrow")}
		${B.pageButtons(pg.page, pg.pages).map((p) => (p == null ? `<span class="gap">…</span>` : btn(p, p, p === pg.page ? "on" : ""))).join("")}
		${btn(pg.page + 1, "›", "arrow")}
	</nav>`
}

const pcs = (n) => `${L.num(n)} pc${Math.abs(Number(n)) === 1 ? "" : "s"}`

function billRow(b) {
	const key = `bill:${b.id}`
	const open = ui.open.has(key)
	const det = bills.details.get(b.id)
	let inner = ""
	if (open) {
		if (!det || det === "loading") inner = `<div class="bill"><div class="muted small">${SPIN} Loading the items…</div></div>`
		else if (det.error) inner = `<div class="bill"><div class="muted small">Could not load the items (${esc(det.error)}). Tap the bill again.</div></div>`
		else inner = billDetail(Object.assign({}, b, det))
	}
	const ret = b.type === "return"
	const kind = b.void ? "Voided" : ret ? "Return" : "Sale"
	return `<div class="item bill-item ${open ? "open" : ""} ${b.void ? "void" : ""}">
		<button class="item-head" data-bill="${esc(b.id)}">
			<span class="bill-ico ${ret ? "ret" : ""}">${ret ? I_RETURN : I_BILLS}</span>
			<div class="item-main">
				<div class="title">${esc(b.no)}</div>
				<div class="muted small">${esc(L.billTime(b.at))} · ${pcs(b.qty)}${b.cashier ? ` · ${esc(b.cashier)}` : ""}</div>
			</div>
			<div class="bill-right">
				<div class="amount ${ret ? "bad" : ""}">${ret ? "−" : ""}${L.money(b.total)}</div>
				<div class="kind ${b.void ? "void" : ret ? "ret" : ""}">${kind}</div>
			</div>
		</button>
		${inner}
	</div>`
}

function screenReports(d) {
	const r = L.ranges(d.today)
	const pick = r[ui.range] || null
	const from = pick ? pick.from : ui.from || L.monthStart(d.today)
	const to = pick ? pick.to : ui.to || d.today
	const t = L.totals(d, { from, to, shop: ui.shop })
	const best = L.bestSellers(d, ui.shop).slice(0, 15)
	return `
		<section>
			<div class="chips wrap">${Object.entries(r).map(([k, v]) => `<button class="${ui.range === k ? "on" : ""}" data-range="${k}">${v.label}</button>`).join("")}<button class="${ui.range === "custom" ? "on" : ""}" data-range="custom">Dates…</button></div>
			${ui.range === "custom" ? `<div class="dates"><label>From<input type="date" id="from" value="${esc(from)}" max="${esc(d.today)}"></label><label>To<input type="date" id="to" value="${esc(to)}" max="${esc(d.today)}"></label></div>` : ""}
			<h2>${esc(from === to ? L.niceDate(from) : `${L.niceDate(from)} – ${L.niceDate(to)}`)}</h2>
			${figures(t, { salaries: true })}
		</section>
		${t.byDay.length > 1 ? `<section><h3>Sales by day</h3>${bars(t.byDay)}
			<table class="days"><thead><tr><th>Day</th><th>Bills</th><th>Sales</th><th>Profit</th></tr></thead><tbody>
			${[...t.byDay].reverse().filter((x) => x.sales || x.bills).map((x) => `<tr><td>${esc(L.niceDate(x.date))}</td><td>${L.num(x.bills)}</td><td>${L.num(x.sales)}</td><td class="${x.profit >= 0 ? "" : "bad"}">${L.num(x.profit)}</td></tr>`).join("")}
			</tbody></table></section>` : ""}
		<section>
			<h3>Best sellers · last 30 days</h3>
			${best.length ? `<div class="rank">${best.map((b, i) => `<div class="rank-row"><span class="n">${i + 1}</span><span class="what">${garment(b.code, b.color)}<br><span class="muted small">${esc(b.description)}</span></span><span class="q"><b>${L.num(b.qty)}</b> pcs<br><span class="muted small">${L.money(b.amount)}</span></span></div>`).join("")}</div>` : `<p class="muted">No sales in the last 30 days.</p>`}
		</section>
		<section>
			<h3>Running low · both shops</h3>
			${(d.low || []).length ? `<div class="rank">${d.low.slice(0, 30).map(([desc, size, onHand, sold, cover]) => `<div class="rank-row"><span class="what">${esc(desc)} <b>${esc(size)}</b><br><span class="muted small">sold ${L.num(sold)} in 30 days${cover == null || onHand <= 0 ? "" : ` · lasts ~${Math.max(1, Math.round(cover))} day${Math.round(cover) > 1 ? "s" : ""}`}</span></span><span class="q ${onHand <= 0 ? "bad" : ""}">${onHand <= 0 ? "<b>Sold out</b>" : `<b>${L.num(onHand)}</b> left`}</span></div>`).join("")}</div>` : `<p class="muted">Nothing is running low.</p>`}
		</section>`
}

function localToday() {
	const d = new Date()
	return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`
}

function paint() {
	if (!cfg) return paintNoLink()
	if (!session) return paintLogin()
	const s = ui.summary
	const scrollY = window.scrollY
	let body = ""
	if (ui.error) body += `<div class="notice">${esc(ui.error)}</div>`
	if (s) {
		const d = s.data
		body += ui.tab === "stock" ? screenStock(d) : ui.tab === "bills" ? screenBills(d) : ui.tab === "reports" ? screenReports(d) : screenToday(d)
	} else if (ui.loading) {
		body += `<div class="loading">${SPIN}<span>Loading the shops…</span></div>`
	}
	app().innerHTML = `${header(s)}<main>${body}<div class="foot">Promettis · Garment POS Online<br><button class="link" data-act="signout">Sign out</button></div></main>${tabs()}`
	window.scrollTo(0, scrollY)
	const q = $("#q") || $("#billq")
	if (q && document.activeElement !== q && ui.focusSearch) {
		q.focus()
		q.setSelectionRange(q.value.length, q.value.length)
	}
}

// ---------------------------------------------------------------- taps
document.addEventListener("click", (e) => {
	const b = e.target.closest("button")
	if (!b) return
	if (b.dataset.shop) {
		ui.shop = b.dataset.shop
		store.set("gpos_phone_shop", ui.shop)
		ui.limit = 60
		paint()
		if (ui.tab === "bills") loadBills()
	} else if (b.dataset.tab) {
		ui.tab = b.dataset.tab
		ui.open.clear()
		ui.limit = 60
		paint()
		window.scrollTo(0, 0)
		if (ui.tab === "bills") loadBills({ force: true })
	} else if (b.dataset.billrange) {
		bills.range = b.dataset.billrange
		if (bills.range === "custom" && !bills.from) {
			const today = (ui.summary && ui.summary.data && ui.summary.data.today) || localToday()
			bills.from = L.monthStart(today)
			bills.to = today
		}
		paint()
		loadBills()
	} else if (b.dataset.bill) {
		const k = `bill:${b.dataset.bill}`
		if (ui.open.has(k)) ui.open.delete(k)
		else {
			ui.open.add(k)
			loadDetail(b.dataset.bill)
		}
		paint()
	} else if (b.dataset.billpage) {
		bills.page = Number(b.dataset.billpage) || 1
		paint()
		const top = document.querySelector(".list-bar")
		if (top) window.scrollTo(0, Math.max(0, top.getBoundingClientRect().top + window.scrollY - 150))
	} else if (b.dataset.filter) {
		ui.filter = b.dataset.filter
		ui.limit = 60
		paint()
	} else if (b.dataset.range) {
		ui.range = b.dataset.range
		paint()
	} else if (b.dataset.open) {
		const k = b.dataset.open
		if (ui.open.has(k)) ui.open.delete(k)
		else ui.open.add(k)
		paint()
	} else if (b.dataset.act === "refresh") {
		load()
		if (ui.tab === "bills") loadBills({ force: true })
	} else if (b.dataset.act === "theme") {
		toggleTheme()
		for (const el of document.querySelectorAll('[data-act="theme"]')) {
			el.innerHTML = isDark() ? I_SUN : I_MOON
			el.setAttribute("aria-label", isDark() ? "Light mode" : "Dark mode")
		}
	} else if (b.dataset.act === "more") {
		ui.limit += 100
		paint()
	} else if (b.dataset.act === "signout") {
		if (confirm("Sign out of the shops on this phone?")) {
			forget()
			ui.summary = null
			paintLogin()
		}
	}
})

let typing = null
document.addEventListener("input", (e) => {
	if (e.target.id === "q") {
		ui.query = e.target.value
		ui.limit = 60
		clearTimeout(typing)
		typing = setTimeout(() => {
			ui.focusSearch = true
			paint()
			ui.focusSearch = false
		}, 250)
	} else if (e.target.id === "billq") {
		bills.query = e.target.value
		clearTimeout(typing)
		typing = setTimeout(() => {
			ui.focusSearch = true
			paint()
			ui.focusSearch = false
			loadBills()
		}, 450)
	}
})
document.addEventListener("change", (e) => {
	if (e.target.id === "bfrom" || e.target.id === "bto") {
		bills.from = $("#bfrom").value || bills.from
		bills.to = $("#bto").value || bills.to
		if (bills.from > bills.to) [bills.from, bills.to] = [bills.to, bills.from]
		paint()
		loadBills()
	} else if (e.target.id === "from" || e.target.id === "to") {
		ui.from = $("#from").value
		ui.to = $("#to").value
		if (ui.from > ui.to) [ui.from, ui.to] = [ui.to, ui.from]
		paint()
	}
})

// fresh numbers when the app comes back to the screen, and every minute while open
document.addEventListener("visibilitychange", () => {
	if (document.visibilityState === "visible" && session && cfg) load({ quiet: true })
})
setInterval(() => {
	if (document.visibilityState === "visible" && session && cfg) load({ quiet: true })
}, REFRESH_MS)

// ---------------------------------------------------------------- icons (inline, no downloads)
const svg = (d, size = 22) => `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${d}</svg>`
const ICON = svg(`<path d="M12 4a2 2 0 0 1 1.4 3.4L12 9l9 6.5a1 1 0 0 1-.6 1.8H3.6a1 1 0 0 1-.6-1.8L12 9"/>`, 24)
const REFRESH = svg(`<path d="M21 12a9 9 0 1 1-2.6-6.4L21 8"/><path d="M21 3v5h-5"/>`)
const SPIN = `<span class="spin">${svg(`<path d="M21 12a9 9 0 1 1-9-9"/>`)}</span>`
const I_TODAY = svg(`<rect x="3" y="4" width="18" height="17" rx="2"/><path d="M16 2v4M8 2v4M3 10h18"/>`)
const I_STOCK = svg(`<path d="M21 8 12 3 3 8v8l9 5 9-5z"/><path d="m3 8 9 5 9-5M12 13v8"/>`)
const I_BILLS = svg(`<path d="M6 2h12v20l-3-2-3 2-3-2-3 2z"/><path d="M9 7h6M9 11h6M9 15h4"/>`)
const I_MOON = svg(`<path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z"/>`, 20)
const I_SUN = svg(`<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>`, 20)
const I_RETURN = svg(`<path d="M9 14 4 9l5-5"/><path d="M4 9h11a5 5 0 0 1 0 10h-3"/>`, 18)
const I_REPORT = svg(`<path d="M3 3v18h18"/><path d="M7 15l4-4 3 3 6-6"/>`)

// ---------------------------------------------------------------- start
if ("serviceWorker" in navigator) navigator.serviceWorker.register("./sw.js").catch(() => {})
if (cfg && session && session.refresh) {
	ui.summary = signedIn.last().get(LAST_KEY)
	paint()
	load({ quiet: !!ui.summary })
} else {
	paint()
}
