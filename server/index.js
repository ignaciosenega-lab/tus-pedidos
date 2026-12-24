const express = require("express");
const compression = require("compression");
const cors = require("cors");
const path = require("path");
const fs = require("fs");
const multer = require("multer");
const { getDb } = require("./db");
const os = require("os");
const { execSync } = require("child_process");
const crypto = require("crypto");
const { requireAuth, requireRole } = require("./middleware/auth");
const authRoutes = require("./routes/auth");
const usersRoutes = require("./routes/users");
const catalogRoutes = require("./routes/catalog");
const branchesRoutes = require("./routes/branches");
const menusRoutes = require("./routes/menus");
const campaignsRoutes = require("./routes/campaigns");
const globalRoutes = require("./routes/global");
const menuPublicRoutes = require("./routes/menu-public");
const snapshotsRoutes = require("./routes/snapshots");
const { takeAutoSnapshot } = require("./lib/snapshots");
const { processCampaignQueue } = require("./services/campaignWorker");

const app = express();
const PORT = process.env.PORT || 3000;

/* ── Paths ────────────────────────────────────── */
const DATA_DIR = path.join(__dirname, "data");
const UPLOADS_DIR = path.join(DATA_DIR, "uploads");

// Ensure directories exist
fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(UPLOADS_DIR, { recursive: true });

// Initialize database on startup and share via app.locals
const db = getDb();
app.locals.db = db;
// El feed público del menú arma el catálogo de una sucursal con la misma
// función que la tienda, para que los precios que entregamos a un tercero no
// sean una segunda implementación de las reglas de precio que se desincroniza.
app.locals.readStateFromDb = (slug) => readStateFromDb(slug);
console.log("SQLite database initialized");

/* ── Middleware ────────────────────────────────── */
app.set("trust proxy", true); // Required behind EasyPanel reverse proxy

// HSTS. Sin esta cabecera, escribir "quilmes.pedidos.jirosushi.com.ar" a mano
// arranca por http: el proxy redirige a https enseguida, pero en ese instante
// Chrome ya pintó el cartel de "No es seguro". Con HSTS el navegador se saltea
// el paso y va derecho a https desde la segunda visita.
//
// Sólo sobre https: mandarla sobre http no sirve de nada —el navegador la
// ignora— y la especificación lo desaconseja de plano.
//
// Sin includeSubDomains a propósito: así cada sucursal la fija para su propio
// dominio y no para todo jirosushi.com.ar, donde cuelgan otros sitios que no
// controlamos desde acá. Y sin preload, porque salir de esa lista después es
// un trámite largo con los fabricantes de navegadores.
const HSTS_MAX_AGE = 15552000; // 180 días
app.use((req, res, next) => {
  if (req.secure) {
    res.setHeader("Strict-Transport-Security", `max-age=${HSTS_MAX_AGE}`);
  }
  next();
});
app.use(compression()); // gzip de respuestas (JSON de /api/state y assets) — clave en móviles lentos
app.use(cors());
app.use(express.json({ limit: "50mb" }));

// Subdomain detection: extracts branch slug from Host header
// e.g. canning.pedidos.jirosushi.com.ar → slug "canning"
const BRANCH_DOMAIN = process.env.BRANCH_DOMAIN || ""; // e.g. "pedidos.jirosushi.com.ar"
// Carta pública de solo lectura: subdominio dedicado (ej. menu.jirosushi.com.ar)
// que muestra el catálogo de UNA sucursal fija, sin opción de compra.
const MENU_HOST = process.env.MENU_HOST || "";              // e.g. "menu.jirosushi.com.ar"
const MENU_BRANCH_SLUG = process.env.MENU_BRANCH_SLUG || ""; // sucursal cuya carta se muestra (vacío → primera activa)
console.log("BRANCH_DOMAIN configured as:", BRANCH_DOMAIN || "(not set)");
if (MENU_HOST) console.log("MENU_HOST configured as:", MENU_HOST, "→ sucursal:", MENU_BRANCH_SLUG || "(primera activa)");
app.use((req, _res, next) => {
  req.branchSlug = null;
  req.menuMode = false;
  const host = (req.hostname || req.headers.host || "").split(":")[0];
  // Host de carta pública: fuerza modo solo-lectura sobre una sucursal fija.
  if (MENU_HOST && host === MENU_HOST) {
    req.menuMode = true;
    req.branchSlug = MENU_BRANCH_SLUG || null;
    return next();
  }
  if (BRANCH_DOMAIN && host.endsWith(BRANCH_DOMAIN)) {
    const prefix = host.slice(0, -(BRANCH_DOMAIN.length + 1)); // +1 for the dot
    if (prefix && prefix !== "master" && prefix !== "www") {
      req.branchSlug = prefix;
    }
  }
  next();
});

/* ══════════════════════════════════════════════════
   Schedule helpers
   ══════════════════════════════════════════════════ */

const DAY_NAMES = ["domingo", "lunes", "martes", "miercoles", "jueves", "viernes", "sabado"];

// Normaliza el valor de horarios de un día a un array de slots {open, close}.
// Acepta el formato legacy ({open, close}) y el nuevo (array de slots).
// Devuelve [] cuando el día está cerrado o el valor es inválido.
function normalizeDaySlots(value) {
  if (!value) return [];
  if (Array.isArray(value)) {
    return value.filter(
      (s) => s && typeof s.open === "string" && typeof s.close === "string"
    );
  }
  if (typeof value === "object" && value.open && value.close) {
    return [{ open: value.open, close: value.close }];
  }
  return [];
}

// Devuelve true si currentTime ("HH:MM") cae dentro del slot, manejando
// cruce de medianoche (open > close).
function isWithinSlot(currentTime, slot) {
  const { open, close } = slot;
  if (close > open) return currentTime >= open && currentTime < close;
  // Cruza medianoche: ej. 19:00 - 00:30
  return currentTime >= open || currentTime < close;
}

function isCurrentlyOpen(branch) {
  // Manual override: if admin toggled off, always closed
  if (!branch.is_open) return { open: false, reason: "manual", nextOpen: null, holidayReason: null };

  // Check if branch is temporarily paused
  if (branch.paused_until) {
    const pausedUntil = new Date(branch.paused_until);
    if (pausedUntil > new Date()) {
      return { open: false, reason: "paused", nextOpen: branch.paused_until, holidayReason: null };
    }
  }

  const schedule = safeParseJson(branch.schedule, {});
  const hours = schedule.hours;
  const holidays = schedule.holidays || [];

  // If no schedule configured, use manual toggle only
  if (!hours || Object.keys(hours).length === 0) {
    return { open: !!branch.is_open, reason: "manual", nextOpen: null, holidayReason: null };
  }

  const tz = branch.timezone || "America/Argentina/Buenos_Aires";
  const now = new Date();
  const formatter = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" });
  const todayStr = formatter.format(now); // "YYYY-MM-DD"

  // Check holidays
  const holiday = holidays.find((h) => h.date === todayStr);
  if (holiday) {
    // Find next open day after today
    const nextOpen = findNextOpenTime(hours, holidays, tz, now);
    return { open: false, reason: "holiday", nextOpen, holidayReason: holiday.reason };
  }

  // Get current time in branch timezone
  const timeFmt = new Intl.DateTimeFormat("en-US", { timeZone: tz, hour: "2-digit", minute: "2-digit", hour12: false });
  const currentTime = timeFmt.format(now).replace(/^24:/, "00:");
  const dayOfWeek = new Date(now.toLocaleString("en-US", { timeZone: tz })).getDay();
  const dayName = DAY_NAMES[dayOfWeek];

  const slots = normalizeDaySlots(hours[dayName]);
  if (slots.length === 0) {
    // Closed today by schedule
    const nextOpen = findNextOpenTime(hours, holidays, tz, now);
    return { open: false, reason: "schedule", nextOpen, holidayReason: null };
  }

  // Check if current time is within ANY slot
  const inAnySlot = slots.some((s) => isWithinSlot(currentTime, s));
  if (inAnySlot) {
    return { open: true, reason: "schedule", nextOpen: null, holidayReason: null };
  }

  // Currently closed — find the next slot today whose `open` is still ahead.
  // Si ninguno, salta al próximo día abierto.
  const nextSlotToday = slots
    .filter((s) => s.open > currentTime)
    .sort((a, b) => a.open.localeCompare(b.open))[0];

  const nextOpen = nextSlotToday
    ? nextSlotToday.open
    : findNextOpenTime(hours, holidays, tz, now);

  return { open: false, reason: "schedule", nextOpen, holidayReason: null };
}

function findNextOpenTime(hours, holidays, tz, now) {
  const formatter = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" });
  for (let i = 1; i <= 7; i++) {
    const future = new Date(now.getTime() + i * 86400000);
    const futureStr = formatter.format(future);
    // Skip holidays
    if (holidays.some((h) => h.date === futureStr)) continue;
    const futureDow = new Date(future.toLocaleString("en-US", { timeZone: tz })).getDay();
    const dayName = DAY_NAMES[futureDow];
    const slots = normalizeDaySlots(hours[dayName]);
    if (slots.length > 0) {
      // Primer slot del día por open time
      const first = [...slots].sort((a, b) => a.open.localeCompare(b.open))[0];
      return first.open;
    }
  }
  return null;
}

/* ══════════════════════════════════════════════════
   Aviso global (el mismo cartel en todas las sucursales)
   ══════════════════════════════════════════════════ */

const TZ_DEFECTO = "America/Argentina/Buenos_Aires";

/** Ahora mismo como "YYYY-MM-DDTHH:mm" en hora argentina. Comparable como texto. */
function ahoraLocal(tz = TZ_DEFECTO) {
  const partes = new Intl.DateTimeFormat("en-CA", {
    timeZone: tz,
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hour12: false,
  }).formatToParts(new Date());
  const p = {};
  for (const x of partes) p[x.type] = x.value;
  const hora = p.hour === "24" ? "00" : p.hour;
  return `${p.year}-${p.month}-${p.day}T${hora}:${p.minute}`;
}

function leerAvisoGlobal(db) {
  try {
    const row = db.prepare("SELECT value FROM app_settings WHERE key = 'global_notice'").get();
    const v = row ? safeParseJson(row.value, {}) : {};
    return {
      text: String(v.text || ""),
      until: String(v.until || ""),
      enabled: !!v.enabled,
    };
  } catch {
    // Si la tabla todavía no existe (base vieja sin migrar), no hay aviso global.
    return { text: "", until: "", enabled: false };
  }
}

/**
 * El texto del aviso global si está vigente, o "" si no.
 *
 * `until` se guarda como hora de pared argentina ("2026-12-26T18:00") y se
 * compara contra la hora argentina de ahora, igual que los horarios de
 * atención. Así la fecha significa lo mismo sin importar desde dónde la cargó
 * quien la escribió.
 *
 * Vencido equivale a apagado, sin que nadie toque nada. Es lo que evita que un
 * olvido deje las 47 sucursales sin vender: el cartel tapa la tienda entera, y
 * nadie se entera de que sigue puesto hasta que alguien mira.
 */
function avisoGlobalVigente(db) {
  const a = leerAvisoGlobal(db);
  if (!a.enabled || !a.text.trim()) return "";
  if (a.until && ahoraLocal() >= a.until) return "";
  return a.text;
}

/* ══════════════════════════════════════════════════
   Menu price rule helpers
   ══════════════════════════════════════════════════ */

function applyMenuRule(basePrice, menu) {
  if (!menu || menu.price_rule === "none") return basePrice;
  let price = basePrice;
  if (menu.price_rule === "percentage") {
    price = basePrice * (1 + menu.price_value / 100);
  }
  // Rounding
  switch (menu.rounding) {
    case "round_10":  price = Math.round(price / 10) * 10; break;
    case "round_50":  price = Math.round(price / 50) * 50; break;
    case "round_100": price = Math.round(price / 100) * 100; break;
  }
  return price;
}

/* ══════════════════════════════════════════════════
   Promotion helpers
   ══════════════════════════════════════════════════ */

function isPromotionActiveToday(promo) {
  if (!promo.is_active) return false;
  const now = new Date();
  const todayStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;

  // Días elegidos a mano: la promo corre en cualquiera de ellos, dentro de la
  // ventana de fechas. Es lo que permite un 30% de lunes a jueves. Si la lista
  // está vacía se cae al comportamiento viejo, así nada de lo ya cargado cambia.
  let diasElegidos = [];
  try {
    const parsed = JSON.parse(promo.active_days || "[]");
    if (Array.isArray(parsed)) diasElegidos = parsed.map(Number).filter((d) => d >= 0 && d <= 6);
  } catch {
    diasElegidos = [];
  }

  if (diasElegidos.length > 0) {
    if (!diasElegidos.includes(now.getDay())) return false;
    if (promo.date_from && todayStr < promo.date_from) return false;
    if (promo.date_to && todayStr > promo.date_to) return false;
  } else if (promo.weekly_repeat) {
    if (!promo.date_from) return false;
    const fromDate = new Date(promo.date_from + "T12:00:00");
    if (fromDate.getDay() !== now.getDay()) return false;
    if (todayStr < promo.date_from) return false;
    if (promo.date_to && todayStr > promo.date_to) return false;
  } else {
    if (promo.date_from && todayStr < promo.date_from) return false;
    if (promo.date_to && todayStr > promo.date_to) return false;
  }

  // Time-of-day check
  if (promo.time_from || promo.time_to) {
    const nowMinutes = now.getHours() * 60 + now.getMinutes();
    if (promo.time_from) {
      const [h, m] = promo.time_from.split(":").map(Number);
      if (nowMinutes < h * 60 + (m || 0)) return false;
    }
    if (promo.time_to) {
      const [h, m] = promo.time_to.split(":").map(Number);
      if (nowMinutes >= h * 60 + (m || 0)) return false;
    }
  }

  return true;
}

function applyPromotionsToProducts(products, promoRows, db) {
  // Solo el tipo 'percentage' modifica el precio mostrado del catálogo. Las
  // promos 'same_product_quantity' se aplican a nivel carrito porque
  // dependen de la cantidad pedida — no tocan el precio base del producto.
  const activePromos = promoRows.filter(
    (p) => (p.type || "percentage") === "percentage" && isPromotionActiveToday(p)
  );
  if (activePromos.length === 0) return;

  const promoProductSets = {};
  const promoCategorySets = {};
  for (const promo of activePromos) {
    const scope = promo.apply_scope || (promo.apply_to_all ? "all" : "products");
    if (scope === "products") {
      const ppRows = db.prepare("SELECT product_id FROM promotion_products WHERE promotion_id = ?").all(promo.id);
      promoProductSets[promo.id] = new Set(ppRows.map((r) => String(r.product_id)));
    } else if (scope === "categories") {
      const pcRows = db.prepare("SELECT category_id FROM promotion_categories WHERE promotion_id = ?").all(promo.id);
      promoCategorySets[promo.id] = new Set(pcRows.map((r) => String(r.category_id)));
    }
  }

  for (const product of products) {
    let bestDiscount = 0;
    let bestPromoName = "";
    for (const promo of activePromos) {
      const scope = promo.apply_scope || (promo.apply_to_all ? "all" : "products");
      let applies = false;
      if (scope === "all") {
        applies = true;
      } else if (scope === "products") {
        applies = promoProductSets[promo.id]?.has(product.id) || false;
      } else if (scope === "categories") {
        applies = promoCategorySets[promo.id]?.has(product.categoryId) || false;
      }
      if (applies && promo.percentage > bestDiscount) {
        bestDiscount = promo.percentage;
        bestPromoName = promo.name;
      }
    }
    if (bestDiscount > 0) {
      if (product.basePrice != null) {
        product.originalPrice = product.basePrice;
        product.basePrice = Math.round(product.basePrice * (1 - bestDiscount / 100));
      }
      if (product.variants) {
        for (const v of product.variants) {
          v.originalPrice = v.price;
          v.price = Math.round(v.price * (1 - bestDiscount / 100));
        }
      }
      product.activePromotion = bestPromoName;
    }
  }
}

// Marca cada producto que califica para una promo 'same_product_quantity'
// activa con metadata informativa (sin tocar el precio). Esto permite que
// el carrusel "Promos del Día" en el storefront los liste con un badge
// como "🎁 2x1" — el descuento real se aplica a nivel carrito en función
// de la cantidad pedida.
function markSameProductPromos(products, promoRows, db) {
  const activePromos = promoRows.filter(
    (p) => (p.type || "percentage") === "same_product_quantity" && isPromotionActiveToday(p)
  );
  if (activePromos.length === 0) return;

  const promoProductSets = {};
  const promoCategorySets = {};
  for (const promo of activePromos) {
    const scope = promo.apply_scope || (promo.apply_to_all ? "all" : "products");
    if (scope === "products") {
      const ppRows = db.prepare("SELECT product_id FROM promotion_products WHERE promotion_id = ?").all(promo.id);
      promoProductSets[promo.id] = new Set(ppRows.map((r) => String(r.product_id)));
    } else if (scope === "categories") {
      const pcRows = db.prepare("SELECT category_id FROM promotion_categories WHERE promotion_id = ?").all(promo.id);
      promoCategorySets[promo.id] = new Set(pcRows.map((r) => String(r.category_id)));
    }
  }

  for (const product of products) {
    let bestPromo = null;
    for (const promo of activePromos) {
      const scope = promo.apply_scope || (promo.apply_to_all ? "all" : "products");
      let applies = false;
      if (scope === "all") applies = true;
      else if (scope === "products") applies = promoProductSets[promo.id]?.has(product.id) || false;
      else if (scope === "categories") applies = promoCategorySets[promo.id]?.has(product.categoryId) || false;
      if (!applies) continue;
      // Empate: gana la del mayor descuento por unidad.
      if (!bestPromo || promo.percentage > bestPromo.percentage) bestPromo = promo;
    }
    if (bestPromo) {
      // Solo seteamos activePromotion si no hay ya una 'percentage' aplicada
      // (esa modificó el precio y es más explícita visualmente).
      if (!product.activePromotion) product.activePromotion = bestPromo.name;
      product.promotionType = "same_product_quantity";
      product.promotionMinQuantity = bestPromo.min_quantity || 2;
      product.promotionPercentage = bestPromo.percentage;
    }
  }
}

// Devuelve las rows de promotions que aplican a una sucursal: propias +
// apply_all_branches + las que la incluyen via promotion_branches. Mismo
// patrón que usa readStateFromDb.
function getPromoRowsForBranch(db, branchId) {
  return db.prepare(`
    SELECT DISTINCT p.* FROM promotions p
    LEFT JOIN promotion_branches pb ON p.id = pb.promotion_id
    WHERE p.branch_id = ? OR p.apply_all_branches = 1 OR pb.branch_id = ?
    ORDER BY p.id
  `).all(branchId, branchId);
}

// Devuelve las promos activas de tipo 'same_product_quantity' para una sucursal,
// en una forma compacta apta para enviar al cliente y para recomputar el
// descuento del carrito server-side.
function getActiveSameProductPromos(db, promoRows) {
  const out = [];
  for (const promo of promoRows) {
    if ((promo.type || "percentage") !== "same_product_quantity") continue;
    if (!isPromotionActiveToday(promo)) continue;
    const scope = promo.apply_scope || (promo.apply_to_all ? "all" : "products");
    let productIds = [];
    let categoryIds = [];
    if (scope === "products") {
      productIds = db
        .prepare("SELECT product_id FROM promotion_products WHERE promotion_id = ?")
        .all(promo.id)
        .map((r) => String(r.product_id));
    } else if (scope === "categories") {
      categoryIds = db
        .prepare("SELECT category_id FROM promotion_categories WHERE promotion_id = ?")
        .all(promo.id)
        .map((r) => String(r.category_id));
    }
    out.push({
      id: promo.id,
      name: promo.name,
      percentage: promo.percentage,
      min_quantity: promo.min_quantity || 2,
      apply_scope: scope,
      productIds,
      categoryIds,
    });
  }
  return out;
}

// Calcula el descuento auto-aplicado por promos 'same_product_quantity'
// dado el carrito. Comportamiento por pares: por cada `min_quantity` unidades
// del MISMO ítem dentro del scope, esas unidades reciben `percentage` off.
// Las unidades sobrantes (qty % min_quantity) pagan precio lleno.
// Si un mismo ítem califica para varias promos, gana la de mayor descuento.
// Devuelve { total, lines: [{ promoId, promoName, productId, productName, units, discount }] }.
function computeSameProductDiscounts(items, promos) {
  if (!Array.isArray(items) || items.length === 0 || promos.length === 0) {
    return { total: 0, lines: [] };
  }
  const lines = [];
  let total = 0;
  for (const item of items) {
    const qty = Number(item.quantity || item.qty || 0);
    if (qty <= 0) continue;
    const productId = String(item.productId ?? item.product_id ?? "");
    const categoryId = String(item.categoryId ?? item.category_id ?? "");
    const unitPrice = Number(item.originalPrice ?? item.price ?? 0);
    if (unitPrice <= 0) continue;
    // Lo que la promo porcentual YA descontó en este ítem, por unidad. El
    // precio del catálogo viene con ese descuento horneado, así que si no se
    // resta acá los dos descuentos se suman: un 30% + un 2x1 dejaban el
    // producto al 20% de su precio. Las promos no se acumulan — gana la mayor.
    const bakedPerUnit = Math.max(0, unitPrice - Number(item.price ?? unitPrice));

    let bestLine = null;
    for (const promo of promos) {
      let inScope = false;
      if (promo.apply_scope === "all") inScope = true;
      else if (promo.apply_scope === "products") inScope = promo.productIds.includes(productId);
      else if (promo.apply_scope === "categories") inScope = promo.categoryIds.includes(categoryId);
      if (!inScope) continue;

      const minQty = Math.max(2, Number(promo.min_quantity) || 2);
      if (qty < minQty) continue;

      const pairs = Math.floor(qty / minQty);
      const discountedUnits = pairs * minQty;
      const perUnit = Math.round((unitPrice * Number(promo.percentage)) / 100);
      // Solo la diferencia: si la promo porcentual ya descontó más, esto da 0.
      const perUnitNeto = Math.max(0, perUnit - bakedPerUnit);
      const itemDiscount = discountedUnits * perUnitNeto;
      if (itemDiscount > 0 && (!bestLine || itemDiscount > bestLine.discount)) {
        bestLine = {
          promoId: promo.id,
          promoName: promo.name,
          productId,
          productName: item.productName || item.name || "",
          units: discountedUnits,
          discount: itemDiscount,
        };
      }
    }
    if (bestLine) {
      lines.push(bestLine);
      total += bestLine.discount;
    }
  }
  return { total, lines };
}

// Resuelve los cupones activos que aplican a una sucursal para un código dado,
// ordenados del MÁS específico al menos: branch_id exacto > vínculo en
// coupon_branches > apply_all_branches; ante empate, el más nuevo (id DESC).
// Devuelve el array completo de candidatos (el [0] es el que se debe usar).
function resolveCouponsForBranch(db, code, branchId) {
  return db.prepare(`
    SELECT c.*,
      (CASE
        WHEN c.branch_id = @branchId THEN 3
        WHEN EXISTS (SELECT 1 FROM coupon_branches cb WHERE cb.coupon_id = c.id AND cb.branch_id = @branchId) THEN 2
        WHEN c.apply_all_branches = 1 THEN 1
        ELSE 0
      END) AS match_rank
    FROM coupons c
    WHERE UPPER(c.code) = UPPER(@code) AND c.is_active = 1
      AND (c.branch_id = @branchId OR c.apply_all_branches = 1
           OR EXISTS (SELECT 1 FROM coupon_branches cb WHERE cb.coupon_id = c.id AND cb.branch_id = @branchId))
    ORDER BY match_rank DESC, c.id DESC
  `).all({ code: String(code).trim(), branchId });
}

// Fuente de verdad del descuento de un cupón dado el carrito. NO apila con las
// promos activas: devuelve el descuento INCREMENTAL del cupón por encima de lo
// que la promo (percentage baked-in + auto 2x1) ya descuenta. Si la promo es
// igual o mejor, devuelve 0. Usado tanto por /api/coupons/validate como por la
// creación del pedido — el server recalcula SIEMPRE y nunca confía en el
// `discount` cacheado del cliente (que queda viejo si el carrito cambia luego
// de aplicar el cupón, lo que reintroducía el stacking con promos 2x1).
function computeCouponNetDiscount(db, coupon, items, branchId) {
  const targets = coupon.apply_to !== "all"
    ? db.prepare("SELECT * FROM coupon_targets WHERE coupon_id = ?").all(coupon.id)
    : [];
  const targetCatIds = targets.filter((t) => t.target_type === "category").map((t) => String(t.target_id));
  const targetProdIds = targets.filter((t) => t.target_type === "product").map((t) => String(t.target_id));

  const itemsInScope = (items || []).filter((item) => {
    if (coupon.apply_to === "all") return true;
    if (coupon.apply_to === "categories") return targetCatIds.includes(String(item.categoryId));
    if (coupon.apply_to === "products") return targetProdIds.includes(String(item.productId));
    return false;
  });
  if (itemsInScope.length === 0) {
    return { discount: 0, couponDiscount: 0, promoDiscountInScope: 0, originalTotalInScope: 0, inScope: false };
  }

  const originalTotalInScope = itemsInScope.reduce(
    (sum, i) => sum + (i.originalPrice ?? i.price ?? 0) * (i.quantity || 1), 0,
  );
  const oldPromoDiscountInScope = itemsInScope.reduce(
    (sum, i) => sum + (((i.originalPrice ?? i.price ?? 0) - (i.price ?? 0)) * (i.quantity || 1)), 0,
  );
  // Auto-promo (same_product_quantity): depende de la cantidad y NO baja
  // item.price, así que lo recomputamos aparte y lo sumamos al "promo ya
  // descontado" para evitar doble dipping con el cupón.
  const branchPromoRows = getPromoRowsForBranch(db, branchId);
  const branchSameProductPromos = getActiveSameProductPromos(db, branchPromoRows);
  const autoOnScope = computeSameProductDiscounts(itemsInScope, branchSameProductPromos);
  const promoDiscountInScope = oldPromoDiscountInScope + autoOnScope.total;

  let couponDiscount;
  if (coupon.type === "percentage") {
    couponDiscount = Math.round(originalTotalInScope * coupon.value / 100);
  } else {
    couponDiscount = Math.min(coupon.value, originalTotalInScope);
  }

  const discount = Math.max(0, couponDiscount - promoDiscountInScope);
  return {
    discount, couponDiscount, promoDiscountInScope, originalTotalInScope,
    oldPromoDiscountInScope, autoPromoInScope: autoOnScope.total, inScope: true,
  };
}

/* ══════════════════════════════════════════════════
   RULETA DE PREMIOS
   ══════════════════════════════════════════════════ */

// Normalización del teléfono: es la única identidad persistente que tiene el
// comprador en todo el sistema (no hay login). Mismo criterio que usa el
// upsert de app_users y el first_purchase_only de cupones.
function normalizePhone(phone) {
  return String(phone || "").replace(/\D/g, "");
}

// Un teléfono de menos de 8 dígitos no es una identidad: con "1" o "123"
// cualquiera se fabrica un cliente nuevo por cada giro.
const MIN_PHONE_DIGITS = 8;

// Gajos que pueden salir sorteados. El filtro `value > 0` es lo que garantiza
// la regla "siempre gana algo": no existe un gajo perdedor en el pool.
function getActiveWheelPrizes(db, branchId) {
  return db
    .prepare(
      `SELECT * FROM wheel_prizes
        WHERE branch_id = ? AND is_active = 1 AND weight > 0
          AND (
            (type IN ('percentage', 'fixed') AND value > 0)
            OR (type = 'product' AND product_id IS NOT NULL)
          )
        ORDER BY sort_order, id`
    )
    .all(branchId);
}

// Sorteo ponderado y AUDITABLE. Se persisten roll/total_weight/pool_snapshot
// para poder reproducir después qué gajo tenía que salir.
// crypto.randomInt en vez de Math.random(): hace rejection sampling, así que
// no tiene el sesgo de módulo ni es predecible.
function drawWheelPrize(pool) {
  const totalWeight = pool.reduce((sum, p) => sum + Number(p.weight || 0), 0);
  if (totalWeight <= 0) return null;

  const roll = crypto.randomInt(0, totalWeight);
  let acc = 0;
  for (const prize of pool) {
    acc += Number(prize.weight);
    if (roll < acc) return { winner: prize, roll, totalWeight, pool };
  }
  // Inalcanzable si los pesos son consistentes, pero no dejamos caer un null.
  return { winner: pool[pool.length - 1], roll, totalWeight, pool };
}

// Cuánto descuenta REALMENTE un premio sobre un subtotal dado.
// Math.round para alinear con computeCouponNetDiscount: si el cliente
// redondeara distinto que el server, el mensaje de WhatsApp y la fila de
// orders diferirían en un peso y eso aparece como descuadre de caja.
function computeWheelDiscount(spin, subtotal) {
  if (!spin || subtotal <= 0) return 0;
  // Un regalo no baja el total: se suma a la bolsa. Su costo se registra
  // aparte, en applied_discount, para que las métricas digan la verdad.
  if (spin.prize_type === "product") return 0;
  if (spin.prize_min_order > 0 && subtotal < spin.prize_min_order) return 0;

  let discount =
    spin.prize_type === "percentage"
      ? Math.round((subtotal * Number(spin.prize_value)) / 100)
      : Number(spin.prize_value);

  if (spin.prize_max_discount > 0) discount = Math.min(discount, spin.prize_max_discount);
  return Math.max(0, Math.min(discount, subtotal));
}

// Lo que el premio le costó REALMENTE al negocio. Para un descuento es la
// plata que dejó de cobrar; para un regalo, el costo estimado del producto
// (que no se le descontó al cliente pero igual sale de la caja).
function computeWheelCost(spin, wheelDiscount) {
  if (spin && spin.prize_type === "product") return Number(spin.prize_value) || 0;
  return wheelDiscount;
}

// Descuento ya "horneado" en el precio por una promo de tipo percentage.
// NO aparece en promotion_discount (que solo acumula el 2x1), así que si se
// omite, un cliente con 20% de promo activa se lleva ADEMÁS el premio de la
// ruleta. Es la misma cuenta que hace computeCouponNetDiscount.
function computeBakedPromoDiscount(items) {
  if (!Array.isArray(items)) return 0;
  return items.reduce((sum, item) => {
    const original = Number(item.originalPrice ?? item.price) || 0;
    const price = Number(item.price) || 0;
    return sum + Math.max(0, original - price) * (Number(item.quantity) || 0);
  }, 0);
}

// Resuelve el giro de un cliente. Es IDEMPOTENTE: el azar se decide una sola
// vez y después esta función devuelve siempre el mismo premio.
//
// La decisión de fondo es separar AZAR de VIGENCIA:
//   - el azar se fija por (teléfono, ventana de cooldown)
//   - expires_at solo dice si el premio todavía se puede canjear
// Sin esa separación, esperar a que venza el premio sería una máquina de
// re-tiradas gratis: bastaría con dejar pasar una hora para volver a sortear.
function resolveWheelSpin(db, branch, cleanPhone, deviceId) {
  const branchId = branch.id;
  const expiresMinutes = Math.max(5, branch.wheel_expires_minutes || 60);
  const cooldownHours = Math.max(0, branch.wheel_cooldown_hours ?? 24);

  // Las comparaciones de fecha van SIEMPRE dentro del SQL: el schema guarda
  // datetime('now','localtime') (texto local sin zona) y compararlo en JS
  // contra un toISOString() (UTC, con "T") da resultados silenciosamente mal.
  const findLiveByPhone = db.prepare(
    `SELECT * FROM wheel_spins
      WHERE branch_id = ? AND phone = ? AND status = 'pending'
        AND expires_at > datetime('now', 'localtime')`
  );
  const findLiveByDevice = db.prepare(
    `SELECT * FROM wheel_spins
      WHERE branch_id = ? AND device_id = ? AND device_id != '' AND status = 'pending'
        AND expires_at > datetime('now', 'localtime')
      ORDER BY id DESC LIMIT 1`
  );

  const run = db.transaction(() => {
    // 1) Ya tiene un premio vivo con este teléfono → el mismo, sin re-sortear.
    const live = findLiveByPhone.get(branchId, cleanPhone);
    if (live) return { spin: live, alreadySpun: true };

    // 2) Mismo dispositivo, otro teléfono → también le devolvemos ese premio.
    //    Esto es lo que frena el "cambio un dígito del celular y giro de nuevo".
    if (deviceId) {
      const liveDevice = findLiveByDevice.get(branchId, deviceId);
      if (liveDevice) return { spin: liveDevice, alreadySpun: true };
    }

    // 3) Caducar los pendientes vencidos de este teléfono.
    db.prepare(
      `UPDATE wheel_spins SET status = 'expired'
        WHERE branch_id = ? AND phone = ? AND status = 'pending'
          AND expires_at <= datetime('now', 'localtime')`
    ).run(branchId, cleanPhone);

    const last = db
      .prepare(
        "SELECT * FROM wheel_spins WHERE branch_id = ? AND phone = ? ORDER BY id DESC LIMIT 1"
      )
      .get(branchId, cleanPhone);

    if (last && cooldownHours > 0) {
      const withinCooldown = db
        .prepare(
          `SELECT (? > datetime('now', 'localtime', ?)) AS fresh`
        );
      const cutoffArg = `-${cooldownHours} hours`;

      // 4) Ya lo usó en un pedido y sigue dentro del cooldown → no gira de nuevo.
      if (last.status === "consumed" && last.consumed_at) {
        const fresh = withinCooldown.get(last.consumed_at, cutoffArg).fresh;
        if (fresh) {
          // Cuántas horas faltan para que se le libere el giro. Se calcula en
          // SQL para no mezclar el formato de fecha local del schema con Date.
          const left = db
            .prepare(
              `SELECT CAST(
                 (julianday(datetime(?, '+' || ? || ' hours')) - julianday(datetime('now','localtime')))
                 * 24 AS REAL) AS h`
            )
            .get(last.consumed_at, cooldownHours).h;
          return {
            eligible: false,
            reason: "cooldown",
            hoursLeft: Math.max(0, Math.ceil(Number(left) || 0)),
          };
        }
      }

      // 5) STICKY ROLL: venció sin usarlo pero sigue dentro del cooldown.
      //    NO se re-sortea: se revive la MISMA fila con vigencia nueva.
      if (last.status === "expired") {
        const fresh = withinCooldown.get(last.created_at, cutoffArg).fresh;
        if (fresh) {
          db.prepare(
            `UPDATE wheel_spins
                SET status = 'pending',
                    expires_at = datetime('now', 'localtime', ?)
              WHERE id = ?`
          ).run(`+${expiresMinutes} minutes`, last.id);
          return {
            spin: db.prepare("SELECT * FROM wheel_spins WHERE id = ?").get(last.id),
            alreadySpun: true,
          };
        }
      }
    }

    // 6) Recién acá se sortea de verdad.
    const pool = getActiveWheelPrizes(db, branchId);
    const draw = drawWheelPrize(pool);
    if (!draw) return { eligible: false, reason: "no_prizes" };

    const { winner, roll, totalWeight } = draw;
    const token = crypto.randomBytes(16).toString("hex");

    // Un regalo se snapshotea con el precio y la foto que el producto tiene
    // HOY: si mañana cambia de precio o lo borran, el giro viejo sigue siendo
    // legible y su costo sigue siendo el que fue.
    let prizeValue = winner.value;
    let prizeImage = "";
    if (winner.type === "product" && winner.product_id) {
      const prod = db
        .prepare("SELECT name, image_url, base_price FROM products WHERE id = ?")
        .get(winner.product_id);
      if (prod) {
        prizeImage = prod.image_url || "";
        // Si el admin no cargó un costo a mano, usamos el precio de lista.
        if (!prizeValue) {
          const variant = db
            .prepare("SELECT price FROM product_variants WHERE product_id = ? ORDER BY sort_order, id LIMIT 1")
            .get(winner.product_id);
          prizeValue = Number(prod.base_price) || Number(variant?.price) || 0;
        }
      }
    }

    const result = db
      .prepare(
        `INSERT INTO wheel_spins
           (branch_id, phone, device_id, prize_id, prize_label, prize_type, prize_value,
            prize_max_discount, prize_min_order, prize_image, roll, total_weight, pool_snapshot,
            token, status, expires_at)
         VALUES (@branch_id, @phone, @device_id, @prize_id, @prize_label, @prize_type, @prize_value,
                 @prize_max_discount, @prize_min_order, @prize_image, @roll, @total_weight, @pool_snapshot,
                 @token, 'pending', datetime('now', 'localtime', @expires))`
      )
      .run({
        branch_id: branchId,
        phone: cleanPhone,
        device_id: deviceId || "",
        prize_id: winner.id,
        prize_label: winner.label,
        prize_type: winner.type,
        prize_value: prizeValue,
        prize_max_discount: winner.max_discount,
        prize_min_order: winner.min_order,
        prize_image: prizeImage,
        roll,
        total_weight: totalWeight,
        pool_snapshot: JSON.stringify(
          pool.map((p) => ({ id: p.id, label: p.label, type: p.type, value: p.value, weight: p.weight }))
        ),
        token,
        expires: `+${expiresMinutes} minutes`,
      });

    return {
      spin: db.prepare("SELECT * FROM wheel_spins WHERE id = ?").get(result.lastInsertRowid),
      alreadySpun: false,
    };
  });

  try {
    return run();
  } catch (e) {
    // Dos requests concurrentes llegaron al paso 6 a la vez y el índice único
    // parcial rechazó el segundo INSERT. El giro del ganador ya existe: lo
    // buscamos y lo devolvemos, que es justo el comportamiento idempotente.
    if (String(e.code || "").startsWith("SQLITE_CONSTRAINT")) {
      const live = findLiveByPhone.get(branchId, cleanPhone);
      if (live) return { spin: live, alreadySpun: true };
    }
    throw e;
  }
}

/* ══════════════════════════════════════════════════
   DB → AdminState (GET /api/state)
   ══════════════════════════════════════════════════ */

function readStateFromDb(branchSlug) {
  // If a slug is provided, find that specific branch; otherwise use the first one
  let branch = null;
  if (branchSlug) {
    branch = db.prepare("SELECT * FROM branches WHERE slug = ? AND is_active = 1").get(branchSlug);
    // Fallback: match slug ignoring hyphens (e.g. "laplata" matches "la-plata")
    if (!branch) {
      const normalized = branchSlug.replace(/-/g, "");
      const all = db.prepare("SELECT * FROM branches WHERE is_active = 1").all();
      branch = all.find((b) => b.slug.replace(/-/g, "") === normalized) || null;
    }
  } else {
    branch = db.prepare("SELECT * FROM branches WHERE is_active = 1 ORDER BY id LIMIT 1").get();
  }
  if (!branch) return null;

  const branchId = branch.id;

  // ── Load menu for this branch (if any) ──
  const menu = branch.menu_id
    ? db.prepare("SELECT * FROM menus WHERE id = ?").get(branch.menu_id)
    : null;

  // ── Categories (with branch visibility filter) ──
  const catRows = db.prepare("SELECT * FROM categories WHERE is_active = 1 ORDER BY sort_order, id").all();
  const visibilityMap = {};
  db.prepare("SELECT category_id, is_visible FROM branch_category_visibility WHERE branch_id = ?")
    .all(branchId)
    .forEach((r) => { visibilityMap[r.category_id] = r.is_visible; });

  const categories = catRows
    .filter((c) => (visibilityMap[c.id] !== undefined ? visibilityMap[c.id] : true))
    .map((c) => ({ id: String(c.id), name: c.name }));

  // ── Branch overrides ──
  const productOverrides = {};
  db.prepare("SELECT * FROM branch_product_overrides WHERE branch_id = ?")
    .all(branchId)
    .forEach((o) => { productOverrides[o.product_id] = o; });

  const variantOverrides = {};
  db.prepare("SELECT * FROM branch_variant_overrides WHERE branch_id = ?")
    .all(branchId)
    .forEach((o) => { variantOverrides[o.variant_id] = o; });

  // ── Products + Variants + Toppings (with overrides applied) ──
  // Regla de visibilidad por exclusividad de menú:
  //  • Producto sin filas en product_exclusive_menus → global (lo ven todas).
  //  • Producto con filas → solo aparece si branch.menu_id está en esa lista.
  // `branch.menu_id ?? -1` evita un bind null si la sucursal no tiene menú
  // asignado (en ese caso solo entran los productos sin exclusividad).
  // Y además: un producto con dueño solo lo ve la sucursal dueña. Sin esto, un
  // "producto propio" de Cipolletti aparecía en la tienda de Comodoro por
  // compartir menú.
  const prodRows = db.prepare(`
    SELECT p.* FROM products p
    WHERE (
            NOT EXISTS (SELECT 1 FROM product_exclusive_menus pem WHERE pem.product_id = p.id)
            OR EXISTS (SELECT 1 FROM product_exclusive_menus pem WHERE pem.product_id = p.id AND pem.menu_id = ?)
          )
      AND (p.owner_branch_id IS NULL OR p.owner_branch_id = ?)
    ORDER BY p.id
  `).all(branch.menu_id ?? -1, branch.id);
  const products = prodRows.map((p) => {
    const override = productOverrides[p.id];
    const isAvailable = override?.is_available !== null && override?.is_available !== undefined
      ? override.is_available : 1;
    if (!isAvailable || !p.is_active) return null;

    const variants = db
      .prepare("SELECT * FROM product_variants WHERE product_id = ? ORDER BY sort_order, id")
      .all(p.id)
      .map((v) => {
        const vOverride = variantOverrides[v.id];
        const vAvailable = vOverride?.is_available !== null && vOverride?.is_available !== undefined
          ? vOverride.is_available : 1;
        if (!vAvailable) return null;
        const vPrice = vOverride?.price_override != null
          ? vOverride.price_override
          : applyMenuRule(v.price, menu);
        return {
          id: String(v.id),
          label: v.label,
          price: vPrice,
          stock: v.stock != null ? v.stock : 0,
        };
      })
      .filter(Boolean);

    const toppings = db
      .prepare("SELECT * FROM product_toppings WHERE product_id = ? ORDER BY sort_order, id")
      .all(p.id)
      .map((t) => ({
        id: String(t.id),
        name: t.name,
        price: t.price,
      }));

    const basePrice = override?.price_override != null
      ? override.price_override
      : applyMenuRule(p.base_price, menu);

    const product = {
      id: String(p.id),
      name: p.name,
      description: p.description,
      categoryId: String(p.category_id),
      imageUrl: p.image_url,
      type: p.type,
      badges: safeParseJson(p.badges, []),
      status: "alta",
      featured: !!p.is_featured,
      private: !!p.is_private,
      gallery: safeParseJson(p.gallery, []),
      toppings,
    };

    if (p.type === "simple") {
      product.basePrice = basePrice;
      product.stock = p.stock != null ? p.stock : 0;
    }
    if (variants.length > 0) {
      product.variants = variants;
    }

    return product;
  }).filter(Boolean);

  // ── Promotions (own + cross-branch) ──
  const promoRows = getPromoRowsForBranch(db, branch.id);
  const promotions = promoRows.map((pr) => {
    const ppRows = db.prepare("SELECT product_id FROM promotion_products WHERE promotion_id = ?").all(pr.id);
    return {
      id: String(pr.id),
      name: pr.name,
      percentage: pr.percentage,
      applyToAll: !!pr.apply_to_all,
      productIds: ppRows.map((r) => String(r.product_id)),
      dateFrom: pr.date_from,
      dateTo: pr.date_to,
      weeklyRepeat: !!pr.weekly_repeat,
    };
  });

  // ── Active promotions (for storefront banner) ──
  const activePromotions = promoRows
    .filter(isPromotionActiveToday)
    .map((pr) => ({
      id: String(pr.id),
      name: pr.name,
      percentage: pr.percentage,
      timeTo: pr.time_to || null,
      type: pr.type || "percentage",
      minQuantity: pr.min_quantity || 1,
    }));

  // ── Apply active promotions to product prices ──
  // (Solo afecta a las promos type='percentage'; las 'same_product_quantity'
  //  se aplican a nivel carrito.)
  applyPromotionsToProducts(products, promoRows, db);

  // ── Marcar productos elegibles para promos 2x1 (carrusel + badges) ──
  markSameProductPromos(products, promoRows, db);

  // ── Promos por unidades repetidas (estilo 2x1) ──
  // Las exponemos en una forma compacta para que el carrito recompute
  // el descuento on-the-fly. El server vuelve a calcular al crear el order.
  const sameProductPromos = getActiveSameProductPromos(db, promoRows);

  // ── Ruleta de premios ──
  // Al cliente le mandamos SOLO label y color de cada gajo. Nunca `weight`
  // (filtraría las probabilidades reales a cualquiera que abra DevTools) ni
  // `value` (permitiría dibujar en pantalla un premio que no ganó). El valor
  // del premio se conoce recién en la respuesta del giro.
  // La query se saltea si la ruleta está apagada: /api/state es no-store y se
  // pide en cada pageview, no vale la pena pagar un SELECT de más.
  const wheel = branch.wheel_enabled
    ? {
        enabled: true,
        expiresMinutes: branch.wheel_expires_minutes || 60,
        slices: getActiveWheelPrizes(db, branch.id).map((p) => ({
          id: p.id,
          label: p.label,
          color: p.color,
        })),
      }
    : { enabled: false, expiresMinutes: 0, slices: [] };

  // ── Coupons (own + cross-branch) ──
  const couponRows = db.prepare(`
    SELECT DISTINCT c.* FROM coupons c
    LEFT JOIN coupon_branches cb ON c.id = cb.coupon_id
    WHERE c.branch_id = ? OR c.apply_all_branches = 1 OR cb.branch_id = ?
    ORDER BY c.id
  `).all(branch.id, branch.id);
  const coupons = couponRows.map((c) => {
    const targets = db.prepare("SELECT * FROM coupon_targets WHERE coupon_id = ?").all(c.id);
    const categoryIds = targets.filter((t) => t.target_type === "category").map((t) => String(t.target_id));
    const productIds = targets.filter((t) => t.target_type === "product").map((t) => String(t.target_id));
    return {
      id: String(c.id),
      code: c.code,
      name: c.name,
      type: c.type,
      value: c.value,
      minOrder: c.min_order,
      maxUses: c.max_uses,
      usedCount: c.used_count,
      applyTo: c.apply_to,
      categoryIds,
      productIds,
      activeDays: safeParseJson(c.active_days, []),
      timeFrom: c.time_from,
      timeTo: c.time_to,
      dateFrom: c.date_from,
      dateTo: c.date_to,
      active: !!c.is_active,
      firstPurchaseOnly: !!(c.first_purchase_only),
    };
  });

  // ── Delivery Zones ──
  const zoneRows = db.prepare("SELECT * FROM delivery_zones WHERE branch_id = ? ORDER BY id").all(branch.id);
  const deliveryZones = zoneRows.map((z) => ({
    id: String(z.id),
    name: z.name,
    polygon: safeParseJson(z.polygon, []),
    cost: z.cost,
    active: !!z.is_active,
    color: z.color,
  }));

  // NOTA: la lista de clientes (app_users) NO se incluye en /api/state. Es un
  // endpoint público que consume la tienda, y mandar todos los clientes (nombre,
  // teléfono, dirección) era un leak de datos + ~1.8MB de peso que hacía que el
  // catálogo tardara en cargar. Los clientes se leen aparte por endpoints admin
  // autenticados (/api/branches/:id/customers, /api/global/customers).

  // ── Business Config (from branch) ──
  const openStatus = isCurrentlyOpen(branch);
  const schedule = safeParseJson(branch.schedule, {});
  // Inherit logo/favicon from master branch if not set
  let logo = branch.logo;
  let favicon = branch.favicon;
  if (!logo || !favicon) {
    const master = db.prepare("SELECT logo, favicon FROM branches WHERE is_active = 1 ORDER BY id LIMIT 1").get();
    if (master) {
      if (!logo) logo = master.logo;
      if (!favicon) favicon = master.favicon;
    }
  }
  // Direct pause check (redundant safety — also checked in isCurrentlyOpen)
  const rawPausedUntil = branch.paused_until || null;
  const isPausedNow = rawPausedUntil && new Date(rawPausedUntil) > new Date();
  const finalIsOpen = isPausedNow ? false : openStatus.open;
  const finalReason = isPausedNow ? "paused" : (openStatus.open ? null : openStatus.reason);

  const businessConfig = {
    title: branch.name,
    email: branch.email,
    address: branch.address,
    addressUrl: branch.address_url,
    url: branch.url,
    description: branch.description,
    phone: branch.phone,
    isOpen: finalIsOpen,
    closedReason: finalReason,
    nextOpenTime: isPausedNow ? rawPausedUntil : openStatus.nextOpen,
    holidayReason: openStatus.holidayReason,
    isPaused: !!isPausedNow,
    pausedUntil: rawPausedUntil,
    schedule,
    logo,
    favicon,
    banners: safeParseJson(branch.banners, []),
    whatsapp: branch.whatsapp,
    socialLinks: safeParseJson(branch.social_links, []),
    sliderImages: safeParseJson(branch.slider_images, []),
    timezone: branch.timezone || "America/Argentina/Buenos_Aires",
    mapsEnabled: !!branch.maps_enabled,
    // Cartel que salta al entrar a la tienda. Vacío = no hay nada que avisar.
    // El aviso global gana sobre el de la sucursal mientras esté vigente. Cuando
    // se apaga o vence, el propio de la sucursal vuelve solo: nunca se pisó.
    notice: avisoGlobalVigente(db) || branch.notice_text || "",
  };

  const paymentConfig = safeParseJson(branch.payment_config, {});
  let styleConfig = safeParseJson(branch.style_config, {});
  // Inherit style from master branch if this branch has no custom styles
  if (Object.keys(styleConfig).length === 0) {
    const masterBranch = db.prepare("SELECT style_config FROM branches WHERE is_active = 1 ORDER BY id LIMIT 1").get();
    if (masterBranch) {
      styleConfig = safeParseJson(masterBranch.style_config, {});
    }
  }

  return {
    branchId: branch.id,
    products,
    categories,
    promotions,
    activePromotions,
    sameProductPromos,
    wheel,
    coupons,
    deliveryZones,
    // Cuánto se perdona que una dirección caiga fuera del borde antes de
    // avisarle al cliente que no llegamos.
    deliveryToleranceM: Number(branch.delivery_tolerance_m) || 0,
    businessConfig,
    paymentConfig,
    styleConfig,
    delayMinutes: branch.delay_minutes || 30,
  };
}

/* ══════════════════════════════════════════════════
   AdminState → DB (POST /api/state)
   ══════════════════════════════════════════════════ */

const writeStateToDb = db.transaction((state, branchSlug) => {
  // Find the target branch by slug, or default to the first one
  let branch = branchSlug
    ? db.prepare("SELECT * FROM branches WHERE slug = ?").get(branchSlug)
    : db.prepare("SELECT * FROM branches ORDER BY id LIMIT 1").get();
  if (!branch) {
    db.prepare("INSERT INTO branches (slug, name) VALUES ('principal', 'Sucursal Principal')").run();
    branch = db.prepare("SELECT * FROM branches ORDER BY id LIMIT 1").get();
  }
  const branchId = branch.id;

  // ── Update branch config ──
  const biz = state.businessConfig || {};
  const pay = state.paymentConfig || {};
  const style = state.styleConfig || {};

  db.prepare(`
    UPDATE branches SET
      name = @name, address = @address, address_url = @address_url,
      whatsapp = @whatsapp, phone = @phone, email = @email,
      description = @description, url = @url, is_open = @is_open,
      logo = @logo, favicon = @favicon, banners = @banners,
      slider_images = @slider_images, social_links = @social_links,
      style_config = @style_config, payment_config = @payment_config,
      updated_at = datetime('now', 'localtime')
    WHERE id = @id
  `).run({
    id: branchId,
    name: biz.title || "Sucursal Principal",
    address: biz.address || "",
    address_url: biz.addressUrl || "",
    whatsapp: biz.whatsapp || "",
    phone: biz.phone || "",
    email: biz.email || "",
    description: biz.description || "",
    url: biz.url || "",
    is_open: biz.isOpen !== false ? 1 : 0,
    logo: biz.logo || "",
    favicon: biz.favicon || "",
    banners: JSON.stringify(biz.banners || []),
    slider_images: JSON.stringify(biz.sliderImages || []),
    social_links: JSON.stringify(biz.socialLinks || []),
    style_config: JSON.stringify(style),
    payment_config: JSON.stringify(pay),
  });

  // ── Clear existing data (order matters for FK constraints) ──
  db.prepare("DELETE FROM promotion_products").run();
  db.prepare("DELETE FROM promotions WHERE branch_id = ?").run(branchId);
  db.prepare("DELETE FROM coupon_targets").run();
  db.prepare("DELETE FROM coupons WHERE branch_id = ?").run(branchId);
  db.prepare("DELETE FROM delivery_zones WHERE branch_id = ?").run(branchId);
  db.prepare("DELETE FROM product_toppings").run();
  db.prepare("DELETE FROM product_variants").run();
  db.prepare("DELETE FROM branch_product_overrides").run();
  db.prepare("DELETE FROM branch_variant_overrides").run();
  db.prepare("DELETE FROM branch_category_visibility").run();
  db.prepare("DELETE FROM products").run();
  db.prepare("DELETE FROM categories").run();
  // Solo tocar app_users si el payload trae la lista (ya no viene en /api/state).
  // Evita borrar todos los clientes si se guarda un state sin `users`.
  if (Array.isArray(state.users)) {
    db.prepare("DELETE FROM app_users").run();
  }

  // ── Categories ──
  const cats = state.categories || [];
  const catIdMap = {}; // old string id → new integer id
  const insertCat = db.prepare(
    "INSERT INTO categories (name, sort_order, is_active) VALUES (@name, @sort_order, 1)"
  );
  cats.forEach((cat, idx) => {
    if (cat.id === "all") {
      catIdMap[cat.id] = null;
      return;
    }
    const result = insertCat.run({ name: cat.name, sort_order: idx });
    catIdMap[cat.id] = Number(result.lastInsertRowid);
  });

  // ── Products + Variants + Toppings ──
  const products = state.products || [];
  const prodIdMap = {};
  const insertProduct = db.prepare(`
    INSERT INTO products (name, description, category_id, image_url, type, base_price, stock, badges, is_active, is_featured, is_private, gallery)
    VALUES (@name, @description, @category_id, @image_url, @type, @base_price, @stock, @badges, @is_active, @is_featured, @is_private, @gallery)
  `);
  const insertVariant = db.prepare(
    "INSERT INTO product_variants (product_id, label, price, stock, sort_order) VALUES (@product_id, @label, @price, @stock, @sort_order)"
  );
  const insertTopping = db.prepare(
    "INSERT INTO product_toppings (product_id, name, price, sort_order) VALUES (@product_id, @name, @price, @sort_order)"
  );

  products.forEach((p) => {
    const categoryId = catIdMap[p.categoryId];
    if (!categoryId) return;

    const result = insertProduct.run({
      name: p.name,
      description: p.description || "",
      category_id: categoryId,
      image_url: p.imageUrl || "",
      type: p.type || "simple",
      base_price: p.basePrice || 0,
      stock: p.stock != null ? p.stock : null,
      badges: JSON.stringify(p.badges || []),
      is_active: p.status !== "baja" ? 1 : 0,
      is_featured: p.featured ? 1 : 0,
      is_private: p.private ? 1 : 0,
      gallery: JSON.stringify(p.gallery || []),
    });
    const productId = Number(result.lastInsertRowid);
    prodIdMap[p.id] = productId;

    if (p.variants) {
      p.variants.forEach((v, idx) => {
        insertVariant.run({
          product_id: productId,
          label: v.label,
          price: v.price,
          stock: v.stock != null ? v.stock : null,
          sort_order: idx,
        });
      });
    }

    if (p.toppings) {
      p.toppings.forEach((t, idx) => {
        insertTopping.run({
          product_id: productId,
          name: t.name,
          price: t.price,
          sort_order: idx,
        });
      });
    }
  });

  // ── Promotions ──
  const promos = state.promotions || [];
  const insertPromo = db.prepare(`
    INSERT INTO promotions (branch_id, name, percentage, apply_to_all, date_from, date_to, weekly_repeat, is_active)
    VALUES (@branch_id, @name, @percentage, @apply_to_all, @date_from, @date_to, @weekly_repeat, 1)
  `);
  const insertPromoProduct = db.prepare(
    "INSERT INTO promotion_products (promotion_id, product_id) VALUES (@promotion_id, @product_id)"
  );
  promos.forEach((promo) => {
    const result = insertPromo.run({
      branch_id: branchId,
      name: promo.name,
      percentage: promo.percentage || 0,
      apply_to_all: promo.applyToAll ? 1 : 0,
      date_from: promo.dateFrom || "",
      date_to: promo.dateTo || "",
      weekly_repeat: promo.weeklyRepeat ? 1 : 0,
    });
    const promoId = Number(result.lastInsertRowid);

    if (!promo.applyToAll && promo.productIds) {
      promo.productIds.forEach((pid) => {
        const newPid = prodIdMap[pid];
        if (newPid) {
          insertPromoProduct.run({ promotion_id: promoId, product_id: newPid });
        }
      });
    }
  });

  // ── Coupons ──
  const coupons = state.coupons || [];
  const insertCoupon = db.prepare(`
    INSERT INTO coupons (branch_id, code, name, type, value, min_order, max_uses, used_count, apply_to, active_days, time_from, time_to, date_from, date_to, is_active)
    VALUES (@branch_id, @code, @name, @type, @value, @min_order, @max_uses, @used_count, @apply_to, @active_days, @time_from, @time_to, @date_from, @date_to, @is_active)
  `);
  const insertCouponTarget = db.prepare(
    "INSERT INTO coupon_targets (coupon_id, target_type, target_id) VALUES (@coupon_id, @target_type, @target_id)"
  );
  coupons.forEach((c) => {
    const result = insertCoupon.run({
      branch_id: branchId,
      code: c.code,
      name: c.name || "",
      type: c.type || "percentage",
      value: c.value || 0,
      min_order: c.minOrder || 0,
      max_uses: c.maxUses || 0,
      used_count: c.usedCount || 0,
      apply_to: c.applyTo || "all",
      active_days: JSON.stringify(c.activeDays || []),
      time_from: c.timeFrom || "",
      time_to: c.timeTo || "",
      date_from: c.dateFrom || "",
      date_to: c.dateTo || "",
      is_active: c.active !== false ? 1 : 0,
    });
    const couponId = Number(result.lastInsertRowid);

    if (c.applyTo === "categories" && c.categoryIds) {
      c.categoryIds.forEach((catStr) => {
        const newCatId = catIdMap[catStr];
        if (newCatId) {
          insertCouponTarget.run({ coupon_id: couponId, target_type: "category", target_id: newCatId });
        }
      });
    }
    if (c.applyTo === "products" && c.productIds) {
      c.productIds.forEach((pid) => {
        const newPid = prodIdMap[pid];
        if (newPid) {
          insertCouponTarget.run({ coupon_id: couponId, target_type: "product", target_id: newPid });
        }
      });
    }
  });

  // ── Delivery Zones ──
  const zones = state.deliveryZones || [];
  const insertZone = db.prepare(
    "INSERT INTO delivery_zones (branch_id, name, polygon, cost, is_active, color) VALUES (@branch_id, @name, @polygon, @cost, @is_active, @color)"
  );
  zones.forEach((z) => {
    insertZone.run({
      branch_id: branchId,
      name: z.name,
      polygon: JSON.stringify(z.polygon || []),
      cost: z.cost || 0,
      is_active: z.active !== false ? 1 : 0,
      color: z.color || "#3B82F6",
    });
  });

  // ── App Users ──
  const users = state.users || [];
  const insertAppUser = db.prepare(
    "INSERT INTO app_users (name, email, phone, address, status, total_spent, last_order_date, registered_at) VALUES (@name, @email, @phone, @address, @status, @total_spent, @last_order_date, @registered_at)"
  );
  users.forEach((u) => {
    insertAppUser.run({
      name: u.name,
      email: u.email || "",
      phone: u.phone || "",
      address: u.address || "",
      status: u.status || "activo",
      total_spent: u.totalSpent || 0,
      last_order_date: u.lastOrderDate || null,
      registered_at: u.registeredAt || new Date().toISOString(),
    });
  });
});

/* ── Utility ─────────────────────────────────── */

function safeParseJson(str, fallback) {
  if (!str) return fallback;
  try {
    return JSON.parse(str);
  } catch {
    return fallback;
  }
}

/* ── API Routes ──────────────────────────────── */

// Auth & Users
app.use("/api/auth", authRoutes);
app.use("/api/users", usersRoutes);

// Global Catalog (master only)
app.use("/api/catalog", catalogRoutes);

// Menus (pricing templates)
app.use("/api/menus", menusRoutes);

// System resources (master only)
let prevNetRx = null;
let prevNetTx = null;
let prevNetTime = null;

app.get("/api/system/resources", requireAuth, requireRole("master"), (req, res) => {
  try {
    // CPU
    const cpus = os.cpus();
    const cpuCount = cpus.length;
    const loadAvg = os.loadavg();
    const cpuUsage = Math.min(100, Math.round((loadAvg[0] / cpuCount) * 100 * 10) / 10);

    // Memory
    const totalMem = os.totalmem();
    const freeMem = os.freemem();
    const usedMem = totalMem - freeMem;
    const memPercent = Math.round((usedMem / totalMem) * 1000) / 10;

    // Disk
    let diskTotal = 0, diskUsed = 0, diskPercent = 0;
    try {
      const dfOut = execSync("df -B1 / 2>/dev/null | tail -1", { encoding: "utf-8" }).trim();
      const parts = dfOut.split(/\s+/);
      if (parts.length >= 4) {
        diskTotal = parseInt(parts[1], 10) || 0;
        diskUsed = parseInt(parts[2], 10) || 0;
        diskPercent = diskTotal > 0 ? Math.round((diskUsed / diskTotal) * 1000) / 10 : 0;
      }
    } catch { /* ignore on non-linux */ }

    // Network (bytes since last call)
    let netRxSpeed = 0, netTxSpeed = 0;
    try {
      const netOut = execSync("cat /proc/net/dev 2>/dev/null", { encoding: "utf-8" });
      let totalRx = 0, totalTx = 0;
      for (const line of netOut.split("\n")) {
        const match = line.match(/^\s*(\w+):\s+(\d+)(?:\s+\d+){7}\s+(\d+)/);
        if (match && match[1] !== "lo") {
          totalRx += parseInt(match[2], 10);
          totalTx += parseInt(match[3], 10);
        }
      }
      const now = Date.now();
      if (prevNetRx !== null && prevNetTime !== null) {
        const elapsed = (now - prevNetTime) / 1000;
        if (elapsed > 0) {
          netRxSpeed = Math.max(0, (totalRx - prevNetRx) / elapsed);
          netTxSpeed = Math.max(0, (totalTx - prevNetTx) / elapsed);
        }
      }
      prevNetRx = totalRx;
      prevNetTx = totalTx;
      prevNetTime = now;
    } catch { /* ignore on non-linux */ }

    // Uptime
    const uptimeSecs = os.uptime();

    res.json({
      cpu: { percent: cpuUsage, cores: cpuCount, loadAvg: loadAvg.map((l) => Math.round(l * 100) / 100) },
      memory: { percent: memPercent, used: usedMem, total: totalMem },
      disk: { percent: diskPercent, used: diskUsed, total: diskTotal },
      network: { rxBytesPerSec: Math.round(netRxSpeed), txBytesPerSec: Math.round(netTxSpeed) },
      uptime: uptimeSecs,
    });
  } catch (err) {
    res.status(500).json({ error: "Error al obtener recursos" });
  }
});

// Public branch listing for branch selector (master domain)
// Must be BEFORE the branches router so /:id doesn't capture "public"
app.get("/api/branches/public", (req, res) => {
  res.set("Cache-Control", "no-store, no-cache, must-revalidate");
  try {
    const branches = db.prepare("SELECT * FROM branches WHERE is_active = 1 AND slug != 'master' ORDER BY name").all();
    const result = branches.map((b) => {
      const openStatus = isCurrentlyOpen(b);
      return {
        id: b.id,
        slug: b.slug,
        name: b.name,
        address: b.address,
        addressUrl: b.address_url,
        phone: b.phone,
        whatsapp: b.whatsapp,
        logo: b.logo,
        // Coordenadas guardadas: con esto el selector ordena por cercanía sin
        // geocodificar nada en el navegador del visitante.
        lat: typeof b.lat === "number" ? b.lat : null,
        lng: typeof b.lng === "number" ? b.lng : null,
        isOpen: openStatus.open,
        nextOpenTime: openStatus.nextOpen,
        holidayReason: openStatus.holidayReason,
      };
    });
    res.json({ branches: result, branchDomain: BRANCH_DOMAIN });
  } catch (e) {
    console.error("Error listing public branches:", e.message);
    res.status(500).json({ error: "Error listando sucursales" });
  }
});

/* ══════════════════════════════════════════════════
   Copia de seguridad descargable (solo master)
   ══════════════════════════════════════════════════ */
// Los snapshots automáticos de config_snapshots NO son un backup: guardan solo
// las tablas de configuración (catálogo, promos, cupones) y viven DENTRO de la
// misma base. Sirven para deshacer un cambio, no para sobrevivir a la pérdida
// del disco: si se pierde el volumen, se van los pedidos, los clientes y los
// snapshots juntos.
//
// Esto baja la base entera —pedidos y clientes incluidos— en un archivo.
//
// Se usa VACUUM INTO y no una copia del archivo: la base está EN USO, y copiar
// un .db mientras SQLite escribe puede dejar un archivo corrupto que recién se
// descubre el día que hace falta. VACUUM INTO produce una copia consistente y
// además compactada.
app.get("/api/backup", requireAuth, requireRole("master"), (req, res) => {
  const stamp = new Date()
    .toLocaleString("sv-SE", { timeZone: "America/Argentina/Buenos_Aires" })
    .replace(/[: ]/g, "-");
  const destino = path.join(DATA_DIR, `backup-${stamp}.db`);

  try {
    // El archivo destino no puede existir.
    if (fs.existsSync(destino)) fs.unlinkSync(destino);
    db.prepare("VACUUM INTO ?").run(destino);

    const bytes = fs.statSync(destino).size;
    console.log(`[backup] ${req.user?.username || "?"} descargó ${bytes} bytes`);

    res.download(destino, `tuspedidos-${stamp}.db`, (err) => {
      // Se borra siempre: no dejamos copias con datos de clientes en el volumen.
      fs.unlink(destino, () => {});
      if (err) console.error("[backup] error enviando:", err.message);
    });
  } catch (e) {
    console.error("[backup] error:", e.message);
    if (fs.existsSync(destino)) fs.unlink(destino, () => {});
    res.status(500).json({ error: "No se pudo generar la copia: " + e.message });
  }
});

// Cuánto pesa y qué hay adentro, para mostrarlo antes de descargar.
app.get("/api/backup/info", requireAuth, requireRole("master"), (_req, res) => {
  try {
    const contar = (t) => {
      try {
        return db.prepare(`SELECT COUNT(*) n FROM ${t}`).get().n;
      } catch {
        return null;
      }
    };
    let bytes = null;
    try {
      bytes = fs.statSync(path.join(DATA_DIR, "tuspedidos.db")).size;
    } catch {
      /* ignore */
    }
    res.json({
      bytes,
      pedidos: contar("orders"),
      clientes: contar("app_users"),
      productos: contar("products"),
      sucursales: contar("branches"),
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

/* ══════════════════════════════════════════════════
   Semilla pública de coordenadas de sucursal
   ══════════════════════════════════════════════════ */
// Si una sucursal todavía no tiene coordenadas, el primer visitante que la vea
// las calcula en su navegador y las manda acá. Así la próxima persona ya las
// encuentra guardadas: el caché deja de ser por navegador y pasa a ser de todos.
//
// Es público a propósito (el visitante no está logueado), pero acotado:
//   · escribe UNA sola vez — si ya hay coordenadas, no se pisan;
//   · solo acepta puntos dentro de Argentina;
//   · nunca devuelve error al cliente, para no romperle la pantalla.
// Lo peor que puede hacer un tercero es dejar una coordenada equivocada en una
// sucursal que no tenía ninguna. Se ve en el panel y se corrige desde ahí.
const AR_BOUNDS = { latMin: -55.1, latMax: -21.7, lngMin: -73.6, lngMax: -53.6 };

app.post("/api/branches/:id/coords", (req, res) => {
  try {
    const id = Number(req.params.id);
    const lat = Number(req.body?.lat);
    const lng = Number(req.body?.lng);

    if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
      return res.json({ saved: false, reason: "invalid" });
    }
    if (
      lat < AR_BOUNDS.latMin || lat > AR_BOUNDS.latMax ||
      lng < AR_BOUNDS.lngMin || lng > AR_BOUNDS.lngMax
    ) {
      return res.json({ saved: false, reason: "out_of_bounds" });
    }

    // Escritura única: el UPDATE solo aplica si todavía no hay nada.
    const info = db
      .prepare(
        `UPDATE branches SET lat = ?, lng = ?
         WHERE id = ? AND (lat IS NULL OR lat = 0) AND (lng IS NULL OR lng = 0)`
      )
      .run(lat, lng, id);

    res.json({ saved: info.changes > 0 });
  } catch (e) {
    console.error("Error guardando coordenadas de sucursal:", e.message);
    res.json({ saved: false, reason: "error" });
  }
});

// Branches & Overrides
app.use("/api/branches", branchesRoutes);

// Campaigns
app.use("/api/campaigns", campaignsRoutes);

// Global (cross-branch master views)
app.use("/api/global", globalRoutes);

// Public menu feed (no auth — consumed by external tools like JIRO_FQC to compare against PDF)
app.use("/api/public", menuPublicRoutes);
app.use("/api/snapshots", snapshotsRoutes);

// Auto-snapshot diario: al startup, intenta tomar uno si el último auto tiene
// >24h; después programa un timer para repetirlo cada 24h. Si el server se
// reinicia, el timer arranca de cero pero el chequeo de minIntervalMs evita
// duplicados ruidosos.
const ONE_DAY_MS = 24 * 60 * 60 * 1000;
try {
  takeAutoSnapshot(db, { reason: "24h", minIntervalMs: ONE_DAY_MS });
} catch (e) {
  console.warn("[snapshots] auto-snapshot inicial saltado:", e.message);
}
setInterval(() => {
  try {
    takeAutoSnapshot(db, { reason: "24h", minIntervalMs: ONE_DAY_MS });
  } catch (e) {
    console.warn("[snapshots] auto-snapshot programado saltado:", e.message);
  }
}, ONE_DAY_MS);

// Get state (public — storefront needs to read products)
// Uses subdomain detection: canning.pedidos.jirosushi.com.ar → branchSlug "canning"
app.get("/api/state", (req, res) => {
  res.set("Cache-Control", "no-store, no-cache, must-revalidate");
  res.set("Pragma", "no-cache");
  try {
    // Host de carta pública: catálogo de solo lectura de una sucursal fija.
    // Resolvemos la sucursal configurada (o la primera activa que no sea master)
    // y marcamos menuMode para que el frontend oculte toda la UI de compra.
    if (req.menuMode) {
      let slug = req.branchSlug;
      if (!slug) {
        const firstBranch = db.prepare(
          "SELECT slug FROM branches WHERE is_active = 1 AND slug != 'master' ORDER BY id LIMIT 1"
        ).get();
        slug = firstBranch ? firstBranch.slug : null;
      }
      const menuState = slug ? readStateFromDb(slug) : null;
      if (!menuState) return res.json(null);
      menuState.menuMode = true;
      return res.json(menuState);
    }

    // If on master domain (no branchSlug), return isMaster flag instead of first branch
    if (!req.branchSlug) {
      // Get first branch's style for theming the master page
      const firstBranch = db.prepare("SELECT * FROM branches WHERE is_active = 1 ORDER BY id LIMIT 1").get();
      const styleConfig = firstBranch ? safeParseJson(firstBranch.style_config, {}) : {};
      const businessConfig = firstBranch ? {
        title: firstBranch.name,
        logo: firstBranch.logo,
        favicon: firstBranch.favicon,
        // El selector de sucursales vive acá, en el dominio master, y necesita
        // saber si Maps está habilitado. Sin esto el buscador de direcciones del
        // selector nunca se enganchaba, aunque el interruptor estuviera prendido.
        mapsEnabled: !!firstBranch.maps_enabled,
      } : {};
      return res.json({ isMaster: true, branchDomain: BRANCH_DOMAIN, styleConfig, businessConfig });
    }

    const state = readStateFromDb(req.branchSlug);
    if (!state) {
      return res.json(null);
    }
    res.json(state);
  } catch (e) {
    console.error("Error reading state from DB:", e.message);
    res.status(500).json({ error: "Error leyendo datos" });
  }
});

// Save state (admin only)
// Branch admins save to their own branch; master saves to the branch from subdomain or default
app.post("/api/state", requireAuth, (req, res) => {
  try {
    const branchSlug = req.branchSlug || (req.user?.branch_id
      ? db.prepare("SELECT slug FROM branches WHERE id = ?").get(req.user.branch_id)?.slug
      : null);
    writeStateToDb(req.body, branchSlug);
    res.json({ ok: true });
  } catch (e) {
    console.error("Error saving state to DB:", e.message);
    res.status(500).json({ error: "Error guardando datos" });
  }
});

/* ══════════════════════════════════════════════════
   Toggle global del buscador Google Maps (admin)
   ══════════════════════════════════════════════════ */
// Es global (la key de Maps es una sola para todo el negocio): se aplica a todas
// las sucursales. Sirve para prender Maps cuando el billing esté OK sin redeploy.
app.get("/api/config/maps-enabled", requireAuth, (_req, res) => {
  const row = db.prepare("SELECT maps_enabled FROM branches ORDER BY id LIMIT 1").get();
  res.json({ enabled: !!(row && row.maps_enabled) });
});

app.post("/api/config/maps-enabled", requireAuth, (req, res) => {
  const enabled = req.body?.enabled ? 1 : 0;
  db.prepare("UPDATE branches SET maps_enabled = ?").run(enabled);
  res.json({ enabled: !!enabled });
});

/* ══════════════════════════════════════════════════
   Public coupon validation (POST /api/coupons/validate)
   ══════════════════════════════════════════════════ */
app.post("/api/coupons/validate", (req, res) => {
  try {
    const { branchId, code, subtotal, items } = req.body;
    if (!branchId || !code) {
      return res.status(400).json({ valid: false, message: "Código requerido" });
    }

    // Si hay varios cupones con el mismo código (duplicados, otra sede, "todas
    // las sucursales"), elegimos el MÁS ESPECÍFICO para esta sucursal de forma
    // determinística (ver resolveCouponsForBranch).
    const candidates = resolveCouponsForBranch(db, code, branchId);
    const coupon = candidates[0];

    if (!coupon) {
      return res.json({ valid: false, message: "Cupón no encontrado o inactivo" });
    }

    // Diag temporal: si hay más de un candidato, dejamos rastro de cuál se eligió
    // y cuáles quedaron, para detectar duplicados rotos en producción.
    if (candidates.length > 1) {
      console.warn(
        `[coupon-validate] code=${code.trim()} branch=${branchId} -> ${candidates.length} candidatos; elegido id=${coupon.id} (branch_id=${coupon.branch_id}, all=${coupon.apply_all_branches}, type=${coupon.type}, value=${coupon.value}). Otros: ` +
        candidates.slice(1).map((c) => `#${c.id}[branch=${c.branch_id},all=${c.apply_all_branches},${c.type}:${c.value}]`).join(", ")
      );
    }

    // Check date range
    const now = new Date();
    const todayStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
    if (coupon.date_from && todayStr < coupon.date_from) {
      return res.json({ valid: false, message: "Este cupón aún no está vigente" });
    }
    if (coupon.date_to && todayStr > coupon.date_to) {
      return res.json({ valid: false, message: "Este cupón ya venció" });
    }

    // Check active days
    const activeDays = safeParseJson(coupon.active_days, []);
    if (activeDays.length > 0 && !activeDays.includes(now.getDay())) {
      return res.json({ valid: false, message: "Este cupón no aplica hoy" });
    }

    // Check time range
    const hhmm = `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;
    if (coupon.time_from && hhmm < coupon.time_from) {
      return res.json({ valid: false, message: "Este cupón aún no está activo en este horario" });
    }
    if (coupon.time_to && hhmm > coupon.time_to) {
      return res.json({ valid: false, message: "Este cupón ya no está activo en este horario" });
    }

    // Check max uses
    if (coupon.max_uses > 0 && coupon.used_count >= coupon.max_uses) {
      return res.json({ valid: false, message: "Este cupón ya alcanzó el límite de usos" });
    }

    // Check first_purchase_only - if phone is provided, validate immediately
    if (coupon.first_purchase_only) {
      const { phone } = req.body;
      if (phone) {
        const cleanPhone = phone.replace(/\D/g, "");
        const previousOrders = db.prepare(
          "SELECT COUNT(*) as count FROM orders WHERE customer_phone = ?"
        ).get(cleanPhone);
        if (previousOrders.count > 0) {
          return res.json({ valid: false, message: "Este cupón es solo para primera compra y ya realizaste un pedido anteriormente" });
        }
      }
    }

    // Check min order
    if (coupon.min_order > 0 && (subtotal || 0) < coupon.min_order) {
      return res.json({ valid: false, message: `Pedido mínimo de $${coupon.min_order} para este cupón` });
    }

    // Descuento NETO del cupón (no apila con promos; toma el mayor). Misma
    // fuente de verdad que usa la creación del pedido.
    const calc = computeCouponNetDiscount(db, coupon, items || [], branchId);
    if (!calc.inScope) {
      return res.json({ valid: false, message: "Este cupón no aplica a los productos de tu pedido" });
    }
    const { discount, couponDiscount, originalTotalInScope, oldPromoDiscountInScope, autoPromoInScope } = calc;

    // Diag temporal: traza del cálculo para auditar descuentos que no cierran.
    console.warn(
      `[coupon-validate] code=${coupon.code} id=${coupon.id} branch=${branchId} ` +
      `type=${coupon.type} value=${coupon.value} | originalInScope=${originalTotalInScope} ` +
      `oldPromoDisc=${oldPromoDiscountInScope} autoPromoDisc=${autoPromoInScope} ` +
      `couponDisc=${couponDiscount} -> discount=${discount}`
    );

    if (discount === 0) {
      return res.json({ valid: false, message: "Este cupón no mejora el descuento actual" });
    }

    res.json({
      valid: true,
      coupon: {
        code: coupon.code,
        name: coupon.name,
        type: coupon.type,
        value: coupon.value,
        discount,
      },
      message: coupon.type === "percentage"
        ? `${coupon.name} — ${coupon.value}% de descuento`
        : `${coupon.name} — $${coupon.value} de descuento`,
    });
  } catch (e) {
    console.error("Error validating coupon:", e.message);
    res.status(500).json({ valid: false, message: "Error validando cupón" });
  }
});

/* ══════════════════════════════════════════════════
   Ruleta: giro (POST /api/wheel/spin)
   Público, igual que /api/coupons/validate.
   ══════════════════════════════════════════════════ */

// Válvula anti-script, NO identidad. El bloqueo real de re-tiradas es la
// idempotencia por teléfono + dispositivo; esto solo evita que alguien
// martille el endpoint. El umbral es generoso a propósito: en Argentina el
// tráfico móvil sale por CGNAT y miles de clientes comparten IP saliente,
// así que un límite estrecho bloquearía gente que nunca jugó.
const wheelRateLimit = new Map();
const WHEEL_RATE_MAX = 20;
const WHEEL_RATE_WINDOW_MS = 60 * 60 * 1000;

function wheelRateLimited(ip) {
  const now = Date.now();
  const entry = wheelRateLimit.get(ip);
  if (!entry || now > entry.resetAt) {
    wheelRateLimit.set(ip, { count: 1, resetAt: now + WHEEL_RATE_WINDOW_MS });
    return false;
  }
  entry.count += 1;
  return entry.count > WHEEL_RATE_MAX;
}

app.post("/api/wheel/spin", (req, res) => {
  try {
    const db = req.app.locals.db;
    const { branchId, phone, deviceId, items } = req.body;

    const branch = db
      .prepare("SELECT * FROM branches WHERE id = ? AND is_active = 1")
      .get(Number(branchId));
    if (!branch || !branch.wheel_enabled) {
      return res.json({ ok: false, reason: "disabled" });
    }

    const cleanPhone = normalizePhone(phone);
    if (cleanPhone.length < MIN_PHONE_DIGITS) {
      return res.json({ ok: false, reason: "invalid_phone" });
    }

    if (wheelRateLimited(req.ip)) {
      return res.status(429).json({ ok: false, reason: "rate_limited" });
    }

    // Elegibilidad: la ruleta es solo para quien no tiene ya otro descuento.
    // Acá es por cortesía (para no entregar un premio que después se va a
    // descartar); el chequeo que protege la plata es el de /api/orders.
    if (Array.isArray(items) && items.length > 0) {
      const promoRows = getPromoRowsForBranch(db, branch.id);
      const activePromos = promoRows.filter(isPromotionActiveToday);
      const autoPromo = computeSameProductDiscounts(items, activePromos);
      const bakedPromo = computeBakedPromoDiscount(items);
      if (autoPromo.total > 0 || bakedPromo > 0) {
        return res.json({ ok: false, reason: "not_eligible" });
      }
    }

    const pool = getActiveWheelPrizes(db, branch.id);
    if (pool.length === 0) return res.json({ ok: false, reason: "no_prizes" });

    const result = resolveWheelSpin(db, branch, cleanPhone, String(deviceId || ""));
    if (result.eligible === false) {
      return res.json({
        ok: false,
        reason: result.reason,
        ...(result.hoursLeft !== undefined ? { hoursLeft: result.hoursLeft } : {}),
      });
    }

    const { spin, alreadySpun } = result;
    res.json({
      ok: true,
      alreadySpun,
      token: spin.token,
      expiresAt: spin.expires_at,
      prize: {
        id: spin.prize_id,
        label: spin.prize_label,
        type: spin.prize_type,
        value: spin.prize_value,
        maxDiscount: spin.prize_max_discount,
        minOrder: spin.prize_min_order,
        image: spin.prize_image || "",
      },
    });
  } catch (e) {
    console.error("Error en giro de ruleta:", e.message);
    // Degradación silenciosa: la ruleta nunca puede impedir un pedido.
    res.json({ ok: false, reason: "error" });
  }
});

/* ══════════════════════════════════════════════════
   Public order creation (POST /api/orders)
   Called from the storefront when a customer sends via WhatsApp
   ══════════════════════════════════════════════════ */
app.post("/api/orders", (req, res) => {
  try {
    const {
      branchId, customerName, customerPhone, customerEmail,
      deliveryType, address, lat, lng, floor,
      date, time, instructions, paymentMethod,
      items, subtotal, deliveryCost, discount, total, couponCode,
      wheelToken, deviceId,
    } = req.body;

    if (!branchId || !customerName || !customerPhone) {
      return res.status(400).json({ error: "branchId, customerName y customerPhone son requeridos" });
    }

    // Upsert customer in app_users by phone
    const cleanPhone = customerPhone.replace(/\D/g, "");
    // Extract neighborhood from address (second comma part, strip postal code like "B1842")
    const addrParts = (address || "").split(",").map((s) => s.trim());
    const rawNeighborhood = addrParts.length >= 2 ? addrParts[1] : "";
    const neighborhood = rawNeighborhood.replace(/^[A-Z]\d{4}[A-Z]{0,3}\s*/i, "").trim();
    let customer = db.prepare("SELECT * FROM app_users WHERE phone = ?").get(cleanPhone);
    if (!customer) {
      db.prepare(
        "INSERT INTO app_users (name, phone, email, address, neighborhood) VALUES (?, ?, ?, ?, ?)"
      ).run(customerName, cleanPhone, customerEmail || "", address || "", neighborhood);
      customer = db.prepare("SELECT * FROM app_users WHERE phone = ?").get(cleanPhone);
    } else {
      // Update name/address/neighborhood if they changed
      db.prepare("UPDATE app_users SET name = ?, address = ?, neighborhood = ? WHERE id = ?")
        .run(customerName, address || customer.address, neighborhood || customer.neighborhood, customer.id);
    }

    // Resolvemos el cupón concreto que aplica a ESTA sucursal (mismo criterio
    // que /api/coupons/validate) para no mezclar duplicados entre sedes.
    const orderCoupon = couponCode
      ? resolveCouponsForBranch(db, couponCode, branchId)[0]
      : null;

    // Validate first_purchase_only coupon
    if (orderCoupon && orderCoupon.first_purchase_only) {
      const previousOrders = db.prepare(
        "SELECT COUNT(*) as count FROM orders WHERE customer_phone = ?"
      ).get(cleanPhone);
      if (previousOrders.count > 0) {
        return res.status(400).json({ error: "Este cupón es solo para primera compra y ya realizaste un pedido anteriormente" });
      }
    }

    // Recomputamos server-side el descuento auto-promo (estilo 2x1) a partir
    // de los items y las promos activas de la sucursal. El cliente NO es
    // fuente de verdad para esto: lo recomputamos por seguridad.
    const orderPromoRows = getPromoRowsForBranch(db, branchId);
    const orderSameProductPromos = getActiveSameProductPromos(db, orderPromoRows);
    const autoPromo = computeSameProductDiscounts(items || [], orderSameProductPromos);
    const promotionDiscount = autoPromo.total;

    // Recalculamos el descuento del cupón server-side (misma lógica que /validate):
    // NUNCA confiamos en el `discount` que mandó el cliente, porque queda viejo si
    // el carrito cambió luego de aplicar el cupón (subir cantidad y disparar un 2x1,
    // agregar items, etc.) y se apilaría con el auto-promo recalculado. Tomar siempre
    // el mayor entre cupón y promo, nunca la suma.
    const couponDiscount = orderCoupon
      ? computeCouponNetDiscount(db, orderCoupon, items || [], branchId).discount
      : 0;

    // ── Premio de la ruleta ──
    // El cliente manda un TOKEN OPACO, nunca el descuento: el server resuelve
    // el premio contra wheel_spins y lo recalcula. Mismo criterio que el cupón.
    //
    // El subtotal se recomputa desde los items en vez de confiar en el que
    // manda el cliente: un percentage sobre un subtotal inflado envenenaría
    // wheel_discount y con él todas las métricas de costo de la ruleta.
    const serverSubtotal = (items || []).reduce(
      (sum, i) => sum + (Number(i.price) || 0) * (Number(i.quantity) || 0),
      0
    );
    const bakedPromoDiscount = computeBakedPromoDiscount(items || []);

    let wheelSpin = null;
    let wheelDiscount = 0;
    if (wheelToken) {
      wheelSpin = db
        .prepare(
          `SELECT * FROM wheel_spins
            WHERE token = ? AND status = 'pending'
              AND expires_at > datetime('now', 'localtime')`
        )
        .get(String(wheelToken));

      // El giro tiene que ser de esta sucursal y de este cliente (por teléfono
      // o por dispositivo), y el cliente no puede tener ya otro descuento.
      const ownerOk =
        wheelSpin &&
        (wheelSpin.phone === cleanPhone ||
          (deviceId && wheelSpin.device_id && wheelSpin.device_id === String(deviceId)));
      const valid =
        wheelSpin &&
        wheelSpin.branch_id === Number(branchId) &&
        ownerOk &&
        couponDiscount === 0 &&
        promotionDiscount === 0 &&
        bakedPromoDiscount === 0;

      if (valid) {
        wheelDiscount = computeWheelDiscount(wheelSpin, serverSubtotal);
      } else {
        // Se descarta en silencio y NUNCA con un 400: el POST del checkout es
        // fire-and-forget sin manejo de error, así que un error haría
        // desaparecer el pedido entero. El warn queda para poder detectar en
        // producción si el criterio del cliente se desalineó del server.
        console.warn(
          `[wheel] token descartado (branch=${branchId} phone=${cleanPhone} ` +
            `found=${!!wheelSpin} coupon=${couponDiscount} promo=${promotionDiscount} baked=${bakedPromoDiscount})`
        );
        wheelSpin = null;
      }
    }

    let computedTotal = Math.max(
      0,
      (Number(subtotal) || 0) +
        (Number(deliveryCost) || 0) -
        couponDiscount -
        promotionDiscount -
        wheelDiscount
    );

    // ── Tope de descuento ──
    // Red de seguridad por si alguna vez se carga mal una promo. Se mide contra
    // el subtotal SIN descuentos, así el tope también alcanza a la promo
    // porcentual, que viene horneada en el precio y no aparece como un
    // descuento aparte. 0 = sin tope.
    const sucursalTope = db
      .prepare("SELECT max_discount_pct FROM branches WHERE id = ?")
      .get(branchId);
    const topePct = Number(sucursalTope?.max_discount_pct) || 0;
    let topeAplicado = false;
    if (topePct > 0 && topePct < 100) {
      const subtotalSinDescuentos = (items || []).reduce(
        (sum, i) => sum + (Number(i.originalPrice ?? i.price) || 0) * (Number(i.quantity) || 0),
        0
      );
      const minimo = Math.round(subtotalSinDescuentos * (1 - topePct / 100)) + (Number(deliveryCost) || 0);
      if (computedTotal < minimo) {
        console.warn(
          `[descuentos] tope del ${topePct}% recortó el pedido de la sucursal ${branchId}: ` +
            `${computedTotal} -> ${minimo} (subtotal sin descuentos ${subtotalSinDescuentos}). ` +
            `Revisar si hay una promoción mal cargada.`
        );
        computedTotal = minimo;
        topeAplicado = true;
      }
    }
    const orderTotal = computedTotal;

    // Las cuatro escrituras van juntas o no va ninguna. Antes eran sueltas: si
    // el proceso moría entre el INSERT y el consumo del giro, el premio quedaba
    // vivo y se podía canjear una segunda vez.
    const persistOrder = db.transaction(() => {
      const result = db.prepare(`
        INSERT INTO orders (
          branch_id, customer_name, customer_phone,
          delivery_type, address, lat, lng, floor,
          date, time, instructions, payment_method,
          items, subtotal, delivery_cost, discount, promotion_discount, total, coupon_code,
          wheel_discount, wheel_spin_id
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        branchId, customerName, cleanPhone,
        deliveryType || "delivery", address || "", lat || null, lng || null, floor || "",
        date || "", time || "", instructions || "", paymentMethod || "Efectivo",
        JSON.stringify(items || []), subtotal || 0, deliveryCost || 0, couponDiscount, promotionDiscount, orderTotal, couponCode || null,
        wheelDiscount, wheelSpin ? wheelSpin.id : null,
      );

      const orderId = Number(result.lastInsertRowid);

      // Increment coupon used_count — SOLO el cupón concreto que se aplicó,
      // no todos los que comparten código entre sucursales.
      if (orderCoupon) {
        db.prepare(
          "UPDATE coupons SET used_count = used_count + 1 WHERE id = ?"
        ).run(orderCoupon.id);
      }

      // Consumir el giro. El `AND status = 'pending'` lo hace idempotente ante
      // un doble POST (el fetch del checkout no espera respuesta ni reintenta
      // de forma controlada, así que puede llegar dos veces).
      if (wheelSpin) {
        db.prepare(
          `UPDATE wheel_spins
              SET status = 'consumed', order_id = ?, applied_discount = ?,
                  consumed_at = datetime('now', 'localtime')
            WHERE id = ? AND status = 'pending'`
        ).run(orderId, computeWheelCost(wheelSpin, wheelDiscount), wheelSpin.id);
      }

      // Update total_spent and last_order_date on customer
      db.prepare(
        "UPDATE app_users SET total_spent = total_spent + ?, last_order_date = datetime('now', 'localtime') WHERE id = ?"
      ).run(orderTotal, customer.id);

      return orderId;
    });

    const orderId = persistOrder();
    res.status(201).json({ ok: true, orderId });
  } catch (e) {
    console.error("Error creating order:", e.message);
    res.status(500).json({ error: "Error creando pedido" });
  }
});

/* ══════════════════════════════════════════════════
   Analytics event tracking (public, called from storefront)
   ══════════════════════════════════════════════════ */
app.post("/api/analytics/event", (req, res) => {
  try {
    const { branchId, eventType, productId, sessionId } = req.body;
    const validTypes = ["session", "product_view", "checkout_start", "order_placed", "maps_load", "maps_geocode", "wheel_shown", "wheel_spun"];
    if (!branchId || !validTypes.includes(eventType)) {
      return res.status(400).json({ error: "Invalid event" });
    }
    db.prepare(
      "INSERT INTO analytics_events (branch_id, event_type, product_id, session_id) VALUES (?, ?, ?, ?)"
    ).run(branchId, eventType, productId || null, sessionId || "");
    res.json({ ok: true });
  } catch (e) {
    console.error("Error tracking event:", e.message);
    res.status(500).json({ error: "Error" });
  }
});

// Upload image (admin only)
const storage = multer.diskStorage({
  destination: UPLOADS_DIR,
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname);
    const name = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}${ext}`;
    cb(null, name);
  },
});
const upload = multer({
  storage,
  limits: { fileSize: 5 * 1024 * 1024 }, // 5 MB
  fileFilter: (_req, file, cb) => {
    if (file.mimetype.startsWith("image/")) cb(null, true);
    else cb(new Error("Solo se permiten imágenes"));
  },
});

app.post("/api/upload", requireAuth, upload.single("image"), (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: "No se recibió imagen" });
  }
  const url = `/api/uploads/${req.file.filename}`;
  res.json({ url });
});

// Serve uploaded images
app.use("/api/uploads", express.static(UPLOADS_DIR));

/* ── Serve frontend (production) ─────────────── */
const publicDir = path.join(__dirname, "public");
if (fs.existsSync(publicDir)) {
  app.use(express.static(publicDir, {
    setHeaders: (res, filePath) => {
      // Los assets de Vite tienen hash en el nombre → cachear fuerte (inmutables).
      // index.html no se cachea, así que un deploy nuevo se toma enseguida.
      if (filePath.includes(`${path.sep}assets${path.sep}`)) {
        res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
      } else if (filePath.endsWith("index.html")) {
        res.setHeader("Cache-Control", "no-cache");
      }
    },
  }));

  // Branch-specific storefront
  app.get("/s/:slug", (req, res) => {
    res.sendFile(path.join(publicDir, "index.html"));
  });

  // SPA fallback
  app.get("*", (_req, res) => {
    res.sendFile(path.join(publicDir, "index.html"));
  });
}

/* ══════════════════════════════════════════════════
   Twilio Webhooks (public, no auth)
   ══════════════════════════════════════════════════ */

// Message status updates (sent/delivered/read/failed)
app.post("/api/webhooks/twilio/status", (req, res) => {
  const { MessageSid, MessageStatus } = req.body;
  if (!MessageSid || !MessageStatus) return res.sendStatus(200);

  const msg = db.prepare("SELECT * FROM campaign_messages WHERE twilio_sid = ?").get(MessageSid);
  if (!msg) return res.sendStatus(200);

  const statusMap = { sent: "sent", delivered: "delivered", read: "read", failed: "failed", undelivered: "undelivered" };
  const newStatus = statusMap[MessageStatus];
  if (!newStatus) return res.sendStatus(200);

  db.prepare("UPDATE campaign_messages SET status = ? WHERE id = ?").run(newStatus, msg.id);

  if (newStatus === "delivered") {
    db.prepare("UPDATE campaign_messages SET delivered_at = datetime('now', 'localtime') WHERE id = ?").run(msg.id);
    db.prepare("UPDATE campaigns SET delivered_count = delivered_count + 1 WHERE id = ?").run(msg.campaign_id);
  } else if (newStatus === "read") {
    db.prepare("UPDATE campaign_messages SET read_at = datetime('now', 'localtime') WHERE id = ?").run(msg.id);
    db.prepare("UPDATE campaigns SET read_count = read_count + 1 WHERE id = ?").run(msg.campaign_id);
  } else if (newStatus === "failed" || newStatus === "undelivered") {
    db.prepare("UPDATE campaigns SET failed_count = failed_count + 1 WHERE id = ?").run(msg.campaign_id);
  }

  res.sendStatus(200);
});

// Incoming messages (opt-out handling)
app.post("/api/webhooks/twilio/incoming", (req, res) => {
  const { From, Body } = req.body;
  if (!From || !Body) return res.sendStatus(200);

  const phone = From.replace("whatsapp:", "").replace(/\D/g, "");
  const bodyLower = Body.trim().toLowerCase();

  // Check for opt-out keywords
  if (["stop", "parar", "no", "baja", "cancelar"].includes(bodyLower)) {
    db.prepare("UPDATE campaign_contacts SET opted_out = 1, opted_out_at = datetime('now', 'localtime') WHERE phone = ?").run(phone);
  }

  // Increment replied_count on latest campaign for this contact
  const contact = db.prepare("SELECT id FROM campaign_contacts WHERE phone = ?").get(phone);
  if (contact) {
    const latestMsg = db.prepare(
      "SELECT campaign_id FROM campaign_messages WHERE contact_id = ? ORDER BY id DESC LIMIT 1"
    ).get(contact.id);
    if (latestMsg) {
      db.prepare("UPDATE campaigns SET replied_count = replied_count + 1 WHERE id = ?").run(latestMsg.campaign_id);
    }
  }

  res.sendStatus(200);
});

/* ── Campaign Worker ─────────────────────────── */
setInterval(() => {
  try {
    processCampaignQueue(db);
  } catch (err) {
    console.error("Campaign worker error:", err.message);
  }
}, 5000);

/* ── Start ────────────────────────────────────── */
app.listen(PORT, () => {
  console.log(`TusPedidos API running on port ${PORT}`);
});
