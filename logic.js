// Garment POS Online - owner's phone: the numbers (no screen code here, so it can be tested).
// The data is the summary each shop computer puts in the cloud (table gpos_summary):
//   days     [date, shop, sales, cost, bills, returns, return_amount, pieces, cash]
//   salaries [date, amount]
//   stock    { styles: [code, description, color, category], sizes: [style#, size, price, qtyA, qtyB, unitCost], totals }
//   bills    [{ no, shop, type, void, at, total, qty, discount, cashier, lines, pay }]
//   best30   [code, description, color, qtyA, qtyB, amountA, amountB]
//   low      [description, size, on hand, sold in 30 days, days of cover]

/**
 * The numbers to show from the two shop computers' summaries, and when each was last seen.
 *   * each shop's sales by day come from THAT shop's own computer (it made those bills),
 *     so the totals never jump between one computer's numbers and the other's (one of them
 *     just switched on and still catching up, or with a wrong clock)
 *   * stock, latest bills, best sellers: the newest summary
 *   * "today" is the phone's own date (given by the app), never a shop computer's clock
 */
export function pickSummary(rows, { today = null } = {}) {
	const list = (Array.isArray(rows) ? rows : []).filter((r) => r && r.data && r.data.v)
	if (!list.length) return null
	// the most up-to-date computer: the one whose newest bill is the latest (a computer that is
	// behind, or whose clock is wrong, has older bill times); then the one that reported last
	const lastBill = (r) => String((r.data.bills && r.data.bills[0] && r.data.bills[0].at) || "")
	const newest = list.reduce((a, b) => {
		const la = lastBill(a)
		const lb = lastBill(b)
		if (la !== lb) return lb > la ? b : a
		return Date.parse(b.updated_at) > Date.parse(a.updated_at) ? b : a
	})
	const seen = { A: null, B: null }
	const own = { A: null, B: null }
	for (const r of list) {
		const code = r.code === "B" ? "B" : "A"
		seen[code] = r.seen_at || r.updated_at || null
		own[code] = r
	}
	const data = Object.assign({}, newest.data)
	if (own.A && own.B) {
		const mine = (code) => ((own[code].data && own[code].data.days) || []).filter((d) => d[1] === code)
		data.days = [...mine("A"), ...mine("B")].sort((a, b) => (a[0] === b[0] ? a[1].localeCompare(b[1]) : b[0].localeCompare(a[0])))
	}
	if (today) data.today = today
	return { data, updated_at: newest.updated_at, seen }
}

const inShop = (shop, rowShop) => shop === "all" || shop === rowShop

// ---------------------------------------------------------------- dates (YYYY-MM-DD, no time zones)
function parts(s) {
	const [y, m, d] = String(s).split("-").map(Number)
	return new Date(Date.UTC(y, m - 1, d))
}
function str(dt) {
	return dt.toISOString().slice(0, 10)
}
export function addDays(s, n) {
	const dt = parts(s)
	dt.setUTCDate(dt.getUTCDate() + n)
	return str(dt)
}
export function monthStart(s) {
	return String(s).slice(0, 7) + "-01"
}
export function prevMonth(s) {
	const dt = parts(monthStart(s))
	dt.setUTCMonth(dt.getUTCMonth() - 1)
	const from = str(dt)
	return { from, to: addDays(monthStart(s), -1) }
}

/** The report ranges offered, from the shops' business day. */
export function ranges(today) {
	return {
		today: { label: "Today", from: today, to: today },
		yesterday: { label: "Yesterday", from: addDays(today, -1), to: addDays(today, -1) },
		week: { label: "Last 7 days", from: addDays(today, -6), to: today },
		month: { label: "This month", from: monthStart(today), to: today },
		lastmonth: Object.assign({ label: "Last month" }, prevMonth(today)),
	}
}

/** Sales, cost, profit... for from..to (both included) and a shop ('A', 'B', 'all'). */
export function totals(data, { from, to, shop = "all" }) {
	const t = { sales: 0, cost: 0, profit: 0, bills: 0, returns: 0, return_amount: 0, pieces: 0, cash: 0, salaries: 0, margin: 0, byDay: [] }
	const days = new Map()
	for (const d of (data && data.days) || []) {
		const [date, s, sales, cost, bills, rets, retAmt, pieces, cash] = d
		if (date < from || date > to || !inShop(shop, s)) continue
		t.sales += sales
		t.cost += cost
		t.bills += bills
		t.returns += rets
		t.return_amount += retAmt
		t.pieces += pieces
		t.cash += cash
		const day = days.get(date) || { date, sales: 0, profit: 0, bills: 0 }
		day.sales += sales
		day.profit += sales - cost
		day.bills += bills
		days.set(date, day)
	}
	for (const [date, amount] of (data && data.salaries) || []) if (date >= from && date <= to) t.salaries += amount
	t.profit = t.sales - t.cost
	t.margin = t.sales > 0 ? (t.profit / t.sales) * 100 : 0
	t.after_salaries = t.profit - t.salaries
	// every day of the range, also days without sales (for the chart), oldest first
	const all = []
	for (let d = from; d <= to && all.length < 400; d = addDays(d, 1)) all.push(days.get(d) || { date: d, sales: 0, profit: 0, bills: 0 })
	t.byDay = all
	for (const k of ["sales", "cost", "profit", "return_amount", "cash", "salaries", "after_salaries"]) t[k] = Math.round(t[k] * 100) / 100
	return t
}

/** Stock totals. The two shops share one stock: the same for every shop picked. */
export function stockTotals(data, _shop = "all") {
	const tt = (data && data.stock && data.stock.totals) || {}
	const a = tt.A || { pieces: 0, cost: 0, retail: 0 }
	const b = tt.B || { pieces: 0, cost: 0, retail: 0 }
	return { pieces: a.pieces + b.pieces, cost: a.cost + b.cost, retail: a.retail + b.retail }
}

const norm = (s) => String(s || "").toLowerCase()

/**
 * Garments with their sizes for a shop, searched (code, name, colour, category, size)
 * and filtered: 'all' | 'in' (has pieces) | 'out' (sold out).
 */
export function stockList(data, { query = "", filter = "all" } = {}) {
	const st = (data && data.stock) || { styles: [], sizes: [] }
	const groups = st.styles.map(([code, description, color, category]) => ({ code, description, color, category, total: 0, sizes: [] }))
	for (const [i, size, price, qa, qb, unitCost = null] of st.sizes) {
		const g = groups[i]
		if (!g) continue
		const q = qa + qb // one stock for both shops
		g.sizes.push({ size, price, unitCost, qa, qb, q })
		g.total += q
	}
	const words = norm(query).split(/\s+/).filter(Boolean)
	return groups.filter((g) => {
		if (filter === "in" && g.total <= 0) return false
		if (filter === "out" && g.total > 0) return false
		if (!words.length) return true
		const hay = norm(`${g.code} ${g.description} ${g.color} ${g.category} ${g.sizes.map((s) => s.size).join(" ")}`)
		return words.every((w) => hay.includes(w))
	})
}

export function billsFor(data, shop = "all") {
	return ((data && data.bills) || []).filter((b) => inShop(shop, b.shop))
}

export function bestSellers(data, shop = "all") {
	return ((data && data.best30) || [])
		.map(([code, description, color, qa, qb, aa, ab]) => ({
			code,
			description,
			color,
			qty: shop === "A" ? qa : shop === "B" ? qb : qa + qb,
			amount: shop === "A" ? aa : shop === "B" ? ab : aa + ab,
		}))
		.filter((r) => r.qty > 0)
		.sort((x, y) => y.qty - x.qty || y.amount - x.amount)
}

// ---------------------------------------------------------------- words on screen
export function money(n) {
	const v = Math.round(Number(n) || 0)
	return `Rs ${v.toLocaleString("en-PK")}`
}

export function num(n) {
	return (Math.round(Number(n) || 0)).toLocaleString("en-PK")
}

/** "just now", "5 min ago", "3 hours ago", "2 days ago" */
export function ago(iso, now = Date.now()) {
	const t = Date.parse(iso)
	if (!Number.isFinite(t)) return "never"
	const s = Math.max(0, Math.round((now - t) / 1000))
	if (s < 90) return "just now"
	const m = Math.round(s / 60)
	if (m < 60) return `${m} min ago`
	const h = Math.round(m / 60)
	if (h < 36) return `${h} hour${h === 1 ? "" : "s"} ago`
	const d = Math.round(h / 24)
	return `${d} day${d === 1 ? "" : "s"} ago`
}

/** "2026-12-07" -> "Mon 7 Dec" */
export function niceDate(s) {
	const dt = parts(s)
	if (Number.isNaN(dt.getTime())) return String(s || "")
	return dt.toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" })
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]
/** A bill's shop time "2026-12-08 13:05[:ss]" -> "8 Dec, 1:05 pm" (no month/day mix-ups) */
export function billTime(s) {
	const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})/.exec(String(s || ""))
	if (!m) return String(s || "")
	const h = Number(m[4])
	return `${Number(m[3])} ${MONTHS[Number(m[2]) - 1]}, ${h % 12 || 12}:${m[5]} ${h < 12 ? "am" : "pm"}`
}
