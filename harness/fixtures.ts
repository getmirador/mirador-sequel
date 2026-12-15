import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** A small coffee shop: categories, products, customers, orders with items, reviews, an audit log and a view, with seeded data. */
export function writeShopDb(path: string) {
  rmSync(path, { force: true });
  const db = new Database(path);
  db.exec("PRAGMA foreign_keys = ON;");
  db.exec(`
  CREATE TABLE categories (id INTEGER PRIMARY KEY, name TEXT NOT NULL, parent_id INTEGER REFERENCES categories(id));
  CREATE TABLE products (id INTEGER PRIMARY KEY, sku TEXT NOT NULL UNIQUE, name TEXT NOT NULL, category_id INTEGER NOT NULL REFERENCES categories(id), price_cents INTEGER NOT NULL, stock INTEGER NOT NULL DEFAULT 0, attributes TEXT, created_at TEXT NOT NULL);
  CREATE TABLE customers (id INTEGER PRIMARY KEY, email TEXT NOT NULL UNIQUE, full_name TEXT NOT NULL, country TEXT, preferences TEXT, marketing_opt_in INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, deleted_at TEXT);
  CREATE TABLE orders (id INTEGER PRIMARY KEY, customer_id INTEGER NOT NULL REFERENCES customers(id), status TEXT NOT NULL, total_cents INTEGER NOT NULL, placed_at TEXT NOT NULL, shipped_at TEXT, notes TEXT);
  CREATE TABLE order_items (id INTEGER PRIMARY KEY, order_id INTEGER NOT NULL REFERENCES orders(id), product_id INTEGER NOT NULL REFERENCES products(id), quantity INTEGER NOT NULL, unit_price_cents INTEGER NOT NULL);
  CREATE INDEX order_items_order_id ON order_items(order_id);
  CREATE TABLE reviews (id INTEGER PRIMARY KEY, product_id INTEGER NOT NULL REFERENCES products(id), customer_id INTEGER NOT NULL REFERENCES customers(id), rating INTEGER NOT NULL, body TEXT, created_at TEXT NOT NULL);
  CREATE TABLE audit_log (id INTEGER PRIMARY KEY, entity TEXT NOT NULL, entity_id INTEGER NOT NULL, action TEXT NOT NULL, actor TEXT, payload TEXT, ip_address TEXT, user_agent TEXT, request_id TEXT, at TEXT NOT NULL);
  CREATE VIEW customer_lifetime_value AS SELECT c.id AS customer_id, c.full_name, COUNT(o.id) AS orders, COALESCE(SUM(o.total_cents), 0) AS lifetime_cents FROM customers c LEFT JOIN orders o ON o.customer_id = c.id GROUP BY c.id;
  `);

  let seed = 42;
  const random = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
  const pick = <T,>(list: T[]) => list[Math.floor(random() * list.length)]!;
  const day = (offset: number) => new Date(Date.UTC(2026, 0, 1) + offset * 86400000).toISOString().replace(".000Z", "Z");

  const categoryNames = ["Coffee", "Tea", "Brewing gear", "Grinders", "Kettles", "Filters", "Mugs", "Gift sets", "Subscriptions", "Spare parts", "Cleaning", "Accessories"];
  const insertCategory = db.prepare("INSERT INTO categories (id, name, parent_id) VALUES (?, ?, ?)");
  categoryNames.forEach((name, index) => insertCategory.run(index + 1, name, index < 3 ? null : 1 + (index % 3)));

  const adjectives = ["Ethiopian", "Colombian", "Kenyan", "Decaf", "Single-origin", "House", "Espresso", "Cold brew", "Ceramic", "Glass", "Steel"];
  const nouns = ["blend", "beans", "dripper", "burr grinder", "gooseneck kettle", "paper filters", "travel mug", "starter kit", "descaler", "scale"];
  const insertProduct = db.prepare("INSERT INTO products VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
  for (let id = 1; id <= 60; id++) {
    const attributes = random() < 0.25 ? null : JSON.stringify({ roast: pick(["light", "medium", "dark"]), weight_g: pick([250, 500, 1000]), tags: [pick(["fruity", "nutty", "chocolate", "floral"]), pick(["bestseller", "new", "limited"])] });
    insertProduct.run(id, `SKU-${String(1000 + id)}`, `${pick(adjectives)} ${pick(nouns)}`, 1 + Math.floor(random() * 12), 500 + Math.floor(random() * 9000), Math.floor(random() * 300), attributes, day(-Math.floor(random() * 400)));
  }

  const first = ["Anna", "Bence", "Chen", "Dalia", "Emre", "Fatima", "Gábor", "Hana", "Ivan", "Julia", "Kofi", "Lena", "Mateo", "Noor", "Olga", "Pál"];
  const last = ["Kovács", "Smith", "Nagy", "García", "Müller", "Okafor", "Tanaka", "Rossi", "Novak", "Silva"];
  const countries = ["HU", "DE", "US", "ES", "JP", "NG", "BR", "GB", null];
  const insertCustomer = db.prepare("INSERT INTO customers VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
  for (let id = 1; id <= 300; id++) {
    const name = `${pick(first)} ${pick(last)}`;
    const preferences = random() < 0.3 ? null : JSON.stringify({ newsletter: random() < 0.5, grind: pick(["whole bean", "espresso", "filter"]), shipping: { express: random() < 0.2, locker: random() < 0.3 } });
    insertCustomer.run(id, `${name.toLowerCase().replace(/[^a-z]+/g, ".")}${id}@example.com`, name, pick(countries), preferences, random() < 0.4 ? 1 : 0, day(-Math.floor(random() * 700)), random() < 0.05 ? day(-Math.floor(random() * 30)) : null);
  }

  const statuses = ["pending", "paid", "shipped", "delivered", "cancelled", "refunded"];
  const insertOrder = db.prepare("INSERT INTO orders VALUES (?, ?, ?, ?, ?, ?, ?)");
  const insertItem = db.prepare("INSERT INTO order_items (order_id, product_id, quantity, unit_price_cents) VALUES (?, ?, ?, ?)");
  db.transaction(() => {
    for (let id = 1; id <= 1200; id++) {
      const status = pick(statuses);
      const placed = -Math.floor(random() * 300);
      insertOrder.run(id, 1 + Math.floor(random() * 300), status, 0, day(placed), status === "shipped" || status === "delivered" ? day(placed + 2) : null, random() < 0.1 ? pick(["Leave at the door", "Gift wrap please", "Call before delivery"]) : null);
      const lines = 1 + Math.floor(random() * 4);
      for (let line = 0; line < lines; line++) insertItem.run(id, 1 + Math.floor(random() * 60), 1 + Math.floor(random() * 3), 500 + Math.floor(random() * 9000));
    }
  })();
  db.exec("UPDATE orders SET total_cents = (SELECT SUM(quantity * unit_price_cents) FROM order_items WHERE order_id = orders.id);");

  const insertReview = db.prepare("INSERT INTO reviews (product_id, customer_id, rating, body, created_at) VALUES (?, ?, ?, ?, ?)");
  for (let index = 0; index < 400; index++) insertReview.run(1 + Math.floor(random() * 60), 1 + Math.floor(random() * 300), 1 + Math.floor(random() * 5), random() < 0.2 ? null : pick(["Great taste, will buy again.", "Arrived late but well packed.", "Too bitter for me.", "Perfect for my morning pour-over!"]), day(-Math.floor(random() * 200)));

  const insertAudit = db.prepare("INSERT INTO audit_log (entity, entity_id, action, actor, payload, ip_address, user_agent, request_id, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)");
  for (let index = 0; index < 500; index++) insertAudit.run(pick(["order", "customer", "product"]), 1 + Math.floor(random() * 300), pick(["create", "update", "delete"]), pick(["system", "admin@example.com", null]), JSON.stringify({ changed: { status: [pick(statuses), pick(statuses)] }, source: "checkout" }), `10.0.${Math.floor(random() * 255)}.${Math.floor(random() * 255)}`, "Mozilla/5.0 (Macintosh; Intel Mac OS X 15_2) AppleWebKit/605.1.15", crypto.randomUUID(), day(-Math.floor(random() * 90)));

  db.close();
}

/** Tables that each point at the one before, enough of them that the ER graph overflows its box. */
export function writeWideDb(path: string, tableCount = 24) {
  rmSync(path, { force: true });
  const db = new Database(path);
  const name = (index: number) => `t${String(index).padStart(2, "0")}_entity`;
  for (let index = 1; index <= tableCount; index++) {
    const reference = index > 1 ? ` REFERENCES ${name(index - 1)}(id)` : "";
    db.exec(`CREATE TABLE ${name(index)} (id INTEGER PRIMARY KEY, label TEXT NOT NULL, prev_id INTEGER${reference}, created_at TEXT, notes TEXT)`);
  }
  db.close();
}

export interface FixtureWorkspace {
  folder: string;
  shopDb: string;
  wideDb: string;
  remove(): void;
}

/** A temporary workspace folder holding data/shop.sqlite and data/wide.sqlite. */
export function makeFixtureWorkspace(): FixtureWorkspace {
  const folder = mkdtempSync(join(tmpdir(), "sequel-harness-"));
  mkdirSync(join(folder, "data"));
  const shopDb = join(folder, "data", "shop.sqlite");
  const wideDb = join(folder, "data", "wide.sqlite");
  writeShopDb(shopDb);
  writeWideDb(wideDb);
  return { folder, shopDb, wideDb, remove: () => rmSync(folder, { recursive: true, force: true }) };
}
