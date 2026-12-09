// Every bill of both shops, read straight from the cloud's copy of the shop data
// (table gpos_rows: one row per bill, line, payment, garment...). The summary the
// shop computers send carries only the newest 50; this reads any day, any month.
//
// Only reads, and only the columns shown: a cashier's name, never the PIN code
// stored in the same row.

const SHOP_STORE = { A: 1, B: 2 }
const PAGE = 1000 // what the cloud gives in one answer

const enc = encodeURIComponent

// the columns of a bill in the list (each as text, the cloud's ->> operator)
const BILL_COLS = [
	"origin", "key",
	"no:data->>doc_no", "type:data->>doc_type", "status:data->>status", "rev:data->>reverses_id",
	"store:data->>store_id", "at:data->>posted_at", "made:data->>created_at", "date:data->>doc_date",
	"total:data->>grand_total", "qty:data->>qty_total", "disc:data->>discount_amount", "by:data->>posted_by",
].join(",")

const BASE = `/rest/v1/gpos_rows?entity=eq.documents&deleted=is.false&data->>doc_type=in.(SALE,SRET)&data->>status=in.(posted,void)`

const shopFilter = (shop) => (SHOP_STORE[shop] ? `&data->>store_id=eq.${SHOP_STORE[shop]}` : "")

/** One page of the bills of from..to (dates as YYYY-MM-DD, both included), newest first. */
export function rangeQuery({ from, to, shop = "all", offset = 0 }) {
	return `${BASE}${shopFilter(shop)}&data->>doc_date=gte.${enc(from)}&data->>doc_date=lte.${enc(to)}` +
		`&select=${BILL_COLS}&order=data->>posted_at.desc.nullslast,key.desc&limit=${PAGE}&offset=${offset}`
}

/** The newest bills of any date (default: 100 = ten pages of ten). */
export function latestQuery({ shop = "all", limit = 100 } = {}) {
	return `${BASE}${shopFilter(shop)}&select=${BILL_COLS}&order=data->>posted_at.desc.nullslast,key.desc&limit=${limit}`
}

/** Page p (1-based) of a list, 10 a page: { items, page, pages, first, last, total } */
export function pageOf(list, p, size = 10) {
	const total = list.length
	const pages = Math.max(1, Math.ceil(total / size))
	const page = Math.min(Math.max(1, Math.floor(Number(p) || 1)), pages)
	const start = (page - 1) * size
	const items = list.slice(start, start + size)
	return { items, page, pages, first: total ? start + 1 : 0, last: start + items.length, total }
}

/** Page buttons to show: 1 … 4 5 [6] 7 8 … 20 (null = a gap) */
export function pageButtons(page, pages) {
	if (pages <= 7) return Array.from({ length: pages }, (_, i) => i + 1)
	const out = [1]
	const from = Math.max(2, Math.min(page - 1, pages - 4))
	const to = Math.min(pages - 1, Math.max(page + 1, 5))
	if (from > 2) out.push(null)
	for (let i = from; i <= to; i++) out.push(i)
	if (to < pages - 1) out.push(null)
	out.push(pages)
	return out
}

/**
 * Bills by number, any date: "2335", "002335", "A-002335", "b 23".
 * Returns { query, shop } (a shop letter typed in front picks that shop), or null.
 */
export function searchQuery(text, shop = "all") {
	const m = /^\s*(?:([ab])\s*[-\s]?\s*)?0*(\d{1,9})\s*$/i.exec(String(text || ""))
	if (!m) return null
	const s = m[1] ? m[1].toUpperCase() : shop
	return {
		shop: s,
		query: `${BASE}${shopFilter(s)}&data->>doc_no=like.${enc("*" + m[2])}&select=${BILL_COLS}&order=data->>posted_at.desc.nullslast,key.desc&limit=200`,
	}
}

/** A void's mirror is not a bill (as the shop computer's own list). */
export const isBill = (r) => r.status === "posted" || (r.status === "void" && !r.rev)

const num = (v) => Number(v) || 0
const shopOf = (store) => (String(store) === "2" ? "B" : "A")

/** cloud row -> the bill as the list shows it */
export function toBill(r, names = new Map()) {
	const shop = shopOf(r.store)
	return {
		id: `${r.origin}:${r.key}`,
		no: `${shop}-${r.no || ""}`,
		shop,
		type: r.type === "SRET" ? "return" : "sale",
		void: r.status === "void",
		at: String(r.at || r.made || r.date || "").slice(0, 16),
		date: r.date || "",
		total: num(r.total),
		qty: num(r.qty),
		discount: num(r.disc),
		cashier: names.get(r.by) || "",
	}
}

/** Sales minus returns of a list, as the shop's reports count them (voided bills left out). */
export function sumUp(bills) {
	const t = { bills: 0, returns: 0, sales: 0, returned: 0, pieces: 0, voids: 0 }
	for (const b of bills) {
		if (b.void) {
			t.voids++
			continue
		}
		if (b.type === "return") {
			t.returns++
			t.returned += b.total
			t.pieces -= b.qty
		} else {
			t.bills++
			t.sales += b.total
			t.pieces += b.qty
		}
	}
	t.net = t.sales - t.returned
	return t
}

// ---------------------------------------------------------------- one bill's items
/** The lines and payments of one bill (id "A:3756"). */
export function linesQuery(id) {
	return `/rest/v1/gpos_rows?entity=eq.document_lines&deleted=is.false&data->>document_id=eq.${enc(id)}` +
		`&select=line:data->>line_no,variant:data->>variant_id,qty:data->>qty,amount:data->>line_total&order=key.asc`
}
export function paysQuery(id) {
	return `/rest/v1/gpos_rows?entity=eq.payments&deleted=is.false&data->>document_id=eq.${enc(id)}` +
		`&select=method:data->>method,amount:data->>amount`
}

/** Rows of a table by identity ("A:12", "B:7"...) in one ask. */
export function byIds(entity, ids, select) {
	const by = new Map()
	for (const id of new Set(ids.filter(Boolean))) {
		const i = id.indexOf(":")
		if (i < 1) continue
		const o = id.slice(0, i)
		if (!by.has(o)) by.set(o, [])
		by.get(o).push(id.slice(i + 1).replace(/[^0-9A-Za-z_-]/g, ""))
	}
	if (!by.size) return null
	const or = [...by].map(([o, keys]) => `and(origin.eq.${o},key.in.(${keys.join(",")}))`).join(",")
	return `/rest/v1/gpos_rows?entity=eq.${entity}&or=(${enc(or)})&select=origin,key,${select}`
}

export const VARIANT_COLS = "size:data->>size_label,product:data->>product_id"
export const PRODUCT_COLS = "code:data->>code,description:data->>description,color:data->>color"
export const USERS_QUERY = `/rest/v1/gpos_rows?entity=eq.users&select=origin,key,name:data->>display_name`

const idOf = (r) => `${r.origin}:${r.key}`

/** Put a bill's items together: [code, description, size, qty, amount] in bill order. */
export function joinLines(lines, variants, products) {
	const v = new Map(variants.map((r) => [idOf(r), r]))
	const p = new Map(products.map((r) => [idOf(r), r]))
	return [...lines]
		.sort((a, b) => num(a.line) - num(b.line))
		.map((l) => {
			const vr = v.get(l.variant) || {}
			const pr = p.get(vr.product) || {}
			return [pr.code || "?", pr.description || "", vr.size || "", num(l.qty), num(l.amount)]
		})
}

export const PAGE_SIZE = PAGE
