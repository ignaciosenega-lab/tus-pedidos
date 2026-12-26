const Database = require("better-sqlite3");
const bcrypt = require("bcryptjs");
const path = require("path");
const fs = require("fs");

const DATA_DIR = path.join(__dirname, "..", "data");
const DB_PATH = path.join(DATA_DIR, "tuspedidos.db");
const SCHEMA_PATH = path.join(__dirname, "schema.sql");

// Ensure data directory exists
fs.mkdirSync(DATA_DIR, { recursive: true });

let db;

function getDb() {
  if (!db) {
    db = new Database(DB_PATH);
    db.pragma("journal_mode = WAL");
    db.pragma("foreign_keys = ON");
    db.pragma("busy_timeout = 5000");

    // Run schema (CREATE IF NOT EXISTS is idempotent)
    const schema = fs.readFileSync(SCHEMA_PATH, "utf-8");
    db.exec(schema);

    // Migrations: add columns that can't be in CREATE IF NOT EXISTS
    const branchCols = db.prepare("PRAGMA table_info(branches)").all().map((c) => c.name);
    if (!branchCols.includes("menu_id")) {
      db.exec("ALTER TABLE branches ADD COLUMN menu_id INTEGER REFERENCES menus(id)");
    }

    // Migrations: add apply_all_branches to promotions/coupons
    const promoCols = db.prepare("PRAGMA table_info(promotions)").all().map((c) => c.name);
    if (!promoCols.includes("apply_all_branches")) {
      db.exec("ALTER TABLE promotions ADD COLUMN apply_all_branches INTEGER NOT NULL DEFAULT 0");
    }
    const couponCols = db.prepare("PRAGMA table_info(coupons)").all().map((c) => c.name);
    if (!couponCols.includes("apply_all_branches")) {
      db.exec("ALTER TABLE coupons ADD COLUMN apply_all_branches INTEGER NOT NULL DEFAULT 0");
    }

    // Migrations: add apply_scope, time_from, time_to to promotions
    if (!promoCols.includes("apply_scope")) {
      db.exec("ALTER TABLE promotions ADD COLUMN apply_scope TEXT NOT NULL DEFAULT 'all'");
      // Backfill: existing promos with apply_to_all=0 → scope='products'
      db.exec("UPDATE promotions SET apply_scope = 'products' WHERE apply_to_all = 0");
    }
    if (!promoCols.includes("time_from")) {
      db.exec("ALTER TABLE promotions ADD COLUMN time_from TEXT NOT NULL DEFAULT ''");
    }
    if (!promoCols.includes("time_to")) {
      db.exec("ALTER TABLE promotions ADD COLUMN time_to TEXT NOT NULL DEFAULT ''");
    }

    // Migrations: tipo de promo y mínimo de unidades para promos "2x1 al
    // mismo producto". Filas legacy quedan con type='percentage' (sin cambio
    // de comportamiento) y min_quantity=1.
    const promoCols2 = db.prepare("PRAGMA table_info(promotions)").all().map((c) => c.name);
    if (!promoCols2.includes("type")) {
      db.exec("ALTER TABLE promotions ADD COLUMN type TEXT NOT NULL DEFAULT 'percentage'");
    }
    if (!promoCols2.includes("min_quantity")) {
      db.exec("ALTER TABLE promotions ADD COLUMN min_quantity INTEGER NOT NULL DEFAULT 1");
    }

    // Migration: descuento auto-aplicado por promos 'same_product_quantity'
    // se persiste separado del cupón en orders.promotion_discount.
    const orderCols = db.prepare("PRAGMA table_info(orders)").all().map((c) => c.name);
    if (!orderCols.includes("promotion_discount")) {
      db.exec("ALTER TABLE orders ADD COLUMN promotion_discount REAL NOT NULL DEFAULT 0");
    }

    // Migration: productos exclusivos por menú (productos "propios" de una
    // sucursal/menú). Si un producto NO tiene filas acá → es global; si tiene
    // filas → solo aparece en sucursales con branches.menu_id en esa lista.
    const pemExists = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='product_exclusive_menus'")
      .get();
    if (!pemExists) {
      db.exec(`
        CREATE TABLE product_exclusive_menus (
          product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
          menu_id    INTEGER NOT NULL REFERENCES menus(id) ON DELETE CASCADE,
          PRIMARY KEY (product_id, menu_id)
        );
        CREATE INDEX idx_pem_menu ON product_exclusive_menus(menu_id);
      `);
    }

    // Migration: puntos de restauración del catálogo / promos / etc.
    const snapsExists = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='config_snapshots'")
      .get();
    if (!snapsExists) {
      db.exec(`
        CREATE TABLE config_snapshots (
          id          INTEGER PRIMARY KEY AUTOINCREMENT,
          name        TEXT    NOT NULL,
          created_at  TEXT    NOT NULL DEFAULT (datetime('now', 'localtime')),
          created_by  TEXT,
          source      TEXT    NOT NULL DEFAULT 'manual'
                      CHECK (source IN ('manual', 'auto')),
          reason      TEXT,
          size_bytes  INTEGER NOT NULL DEFAULT 0,
          payload     TEXT    NOT NULL
        );
        CREATE INDEX idx_snapshots_created ON config_snapshots(created_at DESC);
      `);
    }

    // Migration: add neighborhood to app_users
    const appUserCols = db.prepare("PRAGMA table_info(app_users)").all().map((c) => c.name);
    if (!appUserCols.includes("neighborhood")) {
      db.exec("ALTER TABLE app_users ADD COLUMN neighborhood TEXT NOT NULL DEFAULT ''");
    }

    // Backfill neighborhood from existing addresses
    const emptyNeighborhood = db.prepare("SELECT id, address FROM app_users WHERE neighborhood = '' AND address != ''").all();
    if (emptyNeighborhood.length > 0) {
      const updateStmt = db.prepare("UPDATE app_users SET neighborhood = ? WHERE id = ?");
      for (const row of emptyNeighborhood) {
        const parts = row.address.split(",").map((s) => s.trim());
        if (parts.length >= 2) {
          const hood = parts[1].replace(/^[A-Z]\d{4}[A-Z]{0,3}\s*/i, "").trim();
          if (hood) updateStmt.run(hood, row.id);
        }
      }
    }

    // Migration: add first_purchase_only to coupons
    const couponCols2 = db.prepare("PRAGMA table_info(coupons)").all().map((c) => c.name);
    if (!couponCols2.includes("first_purchase_only")) {
      db.exec("ALTER TABLE coupons ADD COLUMN first_purchase_only INTEGER NOT NULL DEFAULT 0");
    }

    // Migration: add delay_minutes to branches
    const branchCols2 = db.prepare("PRAGMA table_info(branches)").all().map((c) => c.name);
    if (!branchCols2.includes("delay_minutes")) {
      db.exec("ALTER TABLE branches ADD COLUMN delay_minutes INTEGER NOT NULL DEFAULT 30");
    }

    // Migration: add paused_until to branches
    if (!branchCols2.includes("paused_until")) {
      db.exec("ALTER TABLE branches ADD COLUMN paused_until TEXT DEFAULT NULL");
    }

    // Migration: add maps_enabled to branches (toggle del buscador Google Maps).
    // Default 0 (apagado): mientras la facturación de Google esté caída no se
    // carga Maps. Se prende desde Configuración cuando el billing esté OK.
    if (!branchCols2.includes("maps_enabled")) {
      db.exec("ALTER TABLE branches ADD COLUMN maps_enabled INTEGER NOT NULL DEFAULT 0");
    }

    // Migration: aviso de la tienda (el cartel que salta al entrar).
    // Texto libre por sucursal; vacío = no se muestra nada. Sirve para avisar
    // una reforma, una mudanza o lo que sea, sin tener que tocar el código ni
    // esperar un deploy: se escribe y se borra desde Configuración.
    if (!branchCols2.includes("notice_text")) {
      db.exec("ALTER TABLE branches ADD COLUMN notice_text TEXT NOT NULL DEFAULT ''");
      // Quilmes está en reforma, así que el aviso arranca puesto: nadie tiene
      // que acordarse de escribirlo. Va acá adentro, atado a la creación de la
      // columna, para que corra una sola vez — cuando el local reabra y borren
      // el texto desde el panel, un reinicio no se lo vuelve a poner.
      db.prepare("UPDATE branches SET notice_text = ? WHERE slug = ?")
        .run("NOS ESTAMOS RENOVANDO.\nPRÓXIMAMENTE ABRIMOS.", "quilmes");
    }

    // Migration: dueño de un producto propio.
    // La exclusividad de product_exclusive_menus es por MENÚ, y varias
    // sucursales comparten menú: un producto creado en Cipolletti aparecía en
    // Comodoro como "propio", y el encargado de allá podía editarlo o borrarlo.
    // owner_branch_id ata el producto a la sucursal que lo creó.
    // NULL = producto del catálogo global, o uno viejo sin dueño asignado.
    const prodCols = db.prepare("PRAGMA table_info(products)").all().map((c) => c.name);
    if (!prodCols.includes("owner_branch_id")) {
      db.exec("ALTER TABLE products ADD COLUMN owner_branch_id INTEGER REFERENCES branches(id) ON DELETE SET NULL");
      db.exec("CREATE INDEX IF NOT EXISTS idx_products_owner ON products(owner_branch_id)");
    }

    // Migration: días de la semana de una promoción.
    // weekly_repeat solo repetía UN día — el de date_from — así que no había
    // manera de hacer un 30% de lunes a jueves. active_days guarda la lista
    // (0=domingo … 6=sábado), igual que los cupones, que ya lo tenían.
    const promoColsDias = db.prepare("PRAGMA table_info(promotions)").all().map((c) => c.name);
    if (!promoColsDias.includes("active_days")) {
      db.exec("ALTER TABLE promotions ADD COLUMN active_days TEXT NOT NULL DEFAULT '[]'");
      // Las que ya se repetían semanalmente pasan a tener su día en la lista,
      // para que sigan comportándose igual y se puedan editar con la pantalla
      // nueva sin que nadie tenga que volver a cargarlas.
      const viejas = db
        .prepare("SELECT id, date_from FROM promotions WHERE weekly_repeat = 1 AND date_from != ''")
        .all();
      const set = db.prepare("UPDATE promotions SET active_days = ? WHERE id = ?");
      for (const p of viejas) {
        const d = new Date(p.date_from + "T12:00:00");
        if (!isNaN(d.getTime())) set.run(JSON.stringify([d.getDay()]), p.id);
      }
      if (viejas.length) {
        console.log(`[migración] ${viejas.length} promos semanales pasaron a días explícitos`);
      }
    }

    // Migration: tope de descuento por pedido.
    // Red de seguridad contra una promo mal cargada (90% en vez de 9%): por
    // más que se acumulen promos, cupón y ruleta, el pedido nunca baja de
    // (1 - tope) del subtotal sin descuentos. 0 = sin tope.
    if (!branchCols2.includes("delivery_tolerance_m")) {
      // Margen en metros para el aviso de "fuera de zona". Google ubica un
      // barrio privado en su portón y no en su centro, así que una dirección
      // válida puede caer unos metros afuera del borde dibujado.
      db.exec("ALTER TABLE branches ADD COLUMN delivery_tolerance_m INTEGER NOT NULL DEFAULT 300");
    }
    if (!branchCols2.includes("max_discount_pct")) {
      db.exec("ALTER TABLE branches ADD COLUMN max_discount_pct INTEGER NOT NULL DEFAULT 0");
    }

    // Migration: barrios cerrados / countries (ver schema.sql para el porqué).
    db.exec(`
      CREATE TABLE IF NOT EXISTS private_neighborhoods (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        branch_id   INTEGER NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
        name        TEXT    NOT NULL,
        aliases     TEXT    NOT NULL DEFAULT '[]',
        polygon     TEXT    NOT NULL DEFAULT '[]',
        is_active   INTEGER NOT NULL DEFAULT 1,
        color       TEXT    NOT NULL DEFAULT '#3B82F6',
        created_at  TEXT    NOT NULL DEFAULT (datetime('now', 'localtime'))
      );
      CREATE INDEX IF NOT EXISTS idx_barrios_branch ON private_neighborhoods(branch_id);
    `);

    // Migration: centro y radio de un barrio cerrado.
    // Las direcciones que entran por el buscador de Google vienen normalizadas
    // como calle + altura + localidad: NUNCA traen el nombre del country. Por
    // eso buscar el nombre en el texto no alcanza, y hace falta ubicarlos en el
    // mapa. El radio permite tenerlos andando sin dibujar 30 polígonos a mano.
    const barrioCols = db.prepare("PRAGMA table_info(private_neighborhoods)").all().map((c) => c.name);
    if (!barrioCols.includes("lat")) {
      db.exec("ALTER TABLE private_neighborhoods ADD COLUMN lat REAL");
    }
    if (!barrioCols.includes("lng")) {
      db.exec("ALTER TABLE private_neighborhoods ADD COLUMN lng REAL");
    }
    if (!barrioCols.includes("radio_m")) {
      db.exec("ALTER TABLE private_neighborhoods ADD COLUMN radio_m INTEGER NOT NULL DEFAULT 600");
    }

    // Migration: coordenadas de la sucursal.
    // Antes el selector geocodificaba las direcciones de TODAS las sucursales en
    // el navegador de cada visitante, con caché en localStorage — o sea, por
    // navegador. Eso costó USD 102,53 en junio (30.506 geocodificaciones = 39
    // direcciones x 782 visitantes nuevos). Las sucursales no se mueven: se
    // guardan una vez acá y el cliente no le pregunta nada a Google.
    if (!branchCols2.includes("lat")) {
      db.exec("ALTER TABLE branches ADD COLUMN lat REAL");
    }
    if (!branchCols2.includes("lng")) {
      db.exec("ALTER TABLE branches ADD COLUMN lng REAL");
    }

    // Migration: columnas de la ruleta de premios en branches.
    // Default 0 en wheel_enabled: la feature nace apagada en TODAS las
    // sucursales y cada una la prende cuando cargó sus premios.
    if (!branchCols2.includes("wheel_enabled")) {
      db.exec("ALTER TABLE branches ADD COLUMN wheel_enabled INTEGER NOT NULL DEFAULT 0");
    }
    // Cuánto vive un premio ganado antes de vencer (minutos).
    if (!branchCols2.includes("wheel_expires_minutes")) {
      db.exec("ALTER TABLE branches ADD COLUMN wheel_expires_minutes INTEGER NOT NULL DEFAULT 60");
    }
    // Ventana en la que el azar es "pegajoso": dentro de estas horas el mismo
    // teléfono NO vuelve a sortear, se le devuelve el premio que ya tenía.
    if (!branchCols2.includes("wheel_cooldown_hours")) {
      db.exec("ALTER TABLE branches ADD COLUMN wheel_cooldown_hours INTEGER NOT NULL DEFAULT 24");
    }

    // Migration: descuento de la ruleta en orders.
    // Columna propia y no `discount` (que es el del cupón) ni `coupon_code`
    // (que es un puntero funcional a la tabla coupons): es el mismo criterio
    // con el que se agregó promotion_discount para el 2x1, y es lo que
    // permite medir después cuánto costó la ruleta por separado.
    const orderCols2 = db.prepare("PRAGMA table_info(orders)").all().map((c) => c.name);
    if (!orderCols2.includes("wheel_discount")) {
      db.exec("ALTER TABLE orders ADD COLUMN wheel_discount REAL NOT NULL DEFAULT 0");
    }
    if (!orderCols2.includes("wheel_spin_id")) {
      db.exec("ALTER TABLE orders ADD COLUMN wheel_spin_id INTEGER");
    }

    // Migration: permitir premios de tipo 'product' (regalo) en la ruleta.
    // SQLite no deja modificar un CHECK con ALTER TABLE, así que hay que
    // reconstruir la tabla. Se detecta mirando si el CHECK ya admite 'product'.
    try {
      const wpSql = db
        .prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='wheel_prizes'")
        .get();
      if (wpSql && !wpSql.sql.includes("'product'")) {
        const rebuild = db.transaction(() => {
          db.exec(`
            CREATE TABLE wheel_prizes_new (
              id           INTEGER PRIMARY KEY AUTOINCREMENT,
              branch_id    INTEGER NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
              label        TEXT    NOT NULL,
              type         TEXT    NOT NULL DEFAULT 'percentage' CHECK (type IN ('percentage', 'fixed', 'product')),
              product_id   INTEGER REFERENCES products(id) ON DELETE SET NULL,
              value        REAL    NOT NULL DEFAULT 0,
              max_discount REAL    NOT NULL DEFAULT 0,
              min_order    REAL    NOT NULL DEFAULT 0,
              weight       INTEGER NOT NULL DEFAULT 1,
              color        TEXT    NOT NULL DEFAULT '#10b981',
              sort_order   INTEGER NOT NULL DEFAULT 0,
              is_active    INTEGER NOT NULL DEFAULT 1,
              created_at   TEXT    NOT NULL DEFAULT (datetime('now', 'localtime'))
            );
          `);
          db.exec(`
            INSERT INTO wheel_prizes_new
              (id, branch_id, label, type, value, max_discount, min_order, weight, color, sort_order, is_active, created_at)
            SELECT id, branch_id, label, type, value, max_discount, min_order, weight, color, sort_order, is_active, created_at
              FROM wheel_prizes;
          `);
          db.exec("DROP TABLE wheel_prizes;");
          db.exec("ALTER TABLE wheel_prizes_new RENAME TO wheel_prizes;");
          db.exec("CREATE INDEX IF NOT EXISTS idx_wheel_prizes_branch ON wheel_prizes(branch_id, is_active);");
        });
        rebuild();
        console.log("Migration: wheel_prizes ahora admite premios de tipo 'product'");
      }
    } catch (e) {
      console.warn("Migration wheel_prizes (regalo) omitida:", e.message);
    }

    // Migration: foto del producto regalado, snapshoteada en el giro.
    const spinCols = db.prepare("PRAGMA table_info(wheel_spins)").all().map((c) => c.name);
    if (spinCols.length > 0 && !spinCols.includes("prize_image")) {
      db.exec("ALTER TABLE wheel_spins ADD COLUMN prize_image TEXT NOT NULL DEFAULT ''");
    }

    // Migration: tabla de ajustes globales (clave → valor JSON).
    //
    // Nace para el aviso que va en TODAS las sucursales a la vez ("cerrado por
    // fiestas"). Se guarda acá y no en branches.notice_text de cada una por dos
    // razones: ponerlo y sacarlo es una escritura en vez de 47, y el aviso
    // propio de una sucursal (la refacción de Quilmes) no se pisa ni se pierde
    // cuando el global se apaga.
    db.exec(`
      CREATE TABLE IF NOT EXISTS app_settings (
        key        TEXT PRIMARY KEY,
        value      TEXT NOT NULL,
        updated_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
      )
    `);

    // El cartel de las fiestas, puesto de fábrica: queda activo apenas arranca
    // el servidor, sin que nadie entre al panel.
    //
    // Corre UNA sola vez. El guard es la existencia de la clave, no su valor:
    // si el cartel ya se sacó a mano, la fila sigue estando y un redeploy no lo
    // vuelve a poner. Sin eso, cada deploy durante las fiestas cerraría las 47
    // sucursales de nuevo.
    //
    // Se apaga solo el 26/12 a las 18:00, que es cuando abre la mayoría. Nadie
    // tiene que acordarse de nada.
    const yaHayAvisoGlobal = db
      .prepare("SELECT 1 FROM app_settings WHERE key = 'global_notice'")
      .get();
    if (!yaHayAvisoGlobal) {
      db.prepare("INSERT INTO app_settings (key, value) VALUES (?, ?)").run(
        "global_notice",
        JSON.stringify({
          text: "CERRADO POR FIESTAS.\nVOLVEMOS EL 26/12.",
          until: "2026-12-26T18:00",
          enabled: true,
        })
      );
      console.log("Seed: aviso global de fiestas activado hasta 2026-12-26 18:00");
    }

    // Las fiestas terminaron antes de la hora que tenía puesta el cartel: se
    // pidió abrir ya, sin esperar a las 18:00.
    //
    // Se apaga una sola vez, marcado con su propia clave. El marcador importa:
    // sin él, cada redeploy apagaría un cartel que alguien hubiera puesto
    // después (Año Nuevo, por ejemplo), y nadie entendería por qué se cae solo.
    const yaSeApagoFiestas = db
      .prepare("SELECT 1 FROM app_settings WHERE key = 'global_notice_fiestas_off'")
      .get();
    if (!yaSeApagoFiestas) {
      const fila = db
        .prepare("SELECT value FROM app_settings WHERE key = 'global_notice'")
        .get();
      if (fila) {
        let v = {};
        try { v = JSON.parse(fila.value) || {}; } catch { v = {}; }
        if (v.enabled) {
          v.enabled = false;
          db.prepare(
            "UPDATE app_settings SET value = ?, updated_at = datetime('now','localtime') WHERE key = 'global_notice'"
          ).run(JSON.stringify(v));
          console.log("Migration: aviso global de fiestas apagado");
        }
      }
      db.prepare(
        "INSERT OR IGNORE INTO app_settings (key, value) VALUES ('global_notice_fiestas_off', '1')"
      ).run();
    }

    // Migration: normalizar products.type legacy ('variable' → 'options').
    // El commit 8ee8122 cambió el naming pero datos viejos pueden quedar con
    // type='variable' y bloquean cualquier UPDATE por el CHECK constraint.
    try {
      const bad = db
        .prepare("SELECT COUNT(*) as n FROM products WHERE type NOT IN ('simple','options')")
        .get();
      if (bad && bad.n > 0) {
        const result = db
          .prepare("UPDATE products SET type = 'options' WHERE type NOT IN ('simple','options')")
          .run();
        console.log(`Migration: normalized ${result.changes} products with legacy type → 'options'`);
      }
    } catch (e) {
      console.warn("Migration products.type skipped:", e.message);
    }

    // Seed default menu if none exist
    const menuCount = db.prepare("SELECT COUNT(*) as count FROM menus").get();
    if (menuCount.count === 0) {
      db.prepare("INSERT INTO menus (name, price_rule, price_value, rounding) VALUES ('Menú Genérico', 'none', 0, 'none')").run();
    }

    // Seed master user if no users exist
    const userCount = db.prepare("SELECT COUNT(*) as count FROM users").get();
    if (userCount.count === 0) {
      const username = process.env.ADMIN_USER || "admin";
      const password = process.env.ADMIN_PASSWORD || "admin123";
      const hash = bcrypt.hashSync(password, 10);
      db.prepare(
        "INSERT INTO users (username, password_hash, role, display_name) VALUES (?, ?, 'master', 'Administrador')"
      ).run(username, hash);
      console.log(`Master user "${username}" created`);
    }
  }
  return db;
}

function closeDb() {
  if (db) {
    db.close();
    db = null;
  }
}

// Graceful shutdown
process.on("SIGINT", () => {
  closeDb();
  process.exit(0);
});
process.on("SIGTERM", () => {
  closeDb();
  process.exit(0);
});

module.exports = { getDb, closeDb, DB_PATH };
