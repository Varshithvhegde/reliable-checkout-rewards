import { db } from './db';

export const SEED_PRODUCTS = [
  ['p-coffee', 'Specialty Coffee Beans', 129900, 50],
  ['p-mug', 'Ceramic Travel Mug', 79900, 30],
  ['p-notebook', 'Hardcover Notebook', 49900, 100],
  ['p-headphones', 'Studio Headphones', 599900, 8],
  ['p-lamp', 'Desk Lamp', 249900, 3],
  ['p-cable', 'USB-C Cable', 29900, 200]
] as const;

/**
 * Upsert the default catalog products into the database.
 */
export function seedProducts(): number {
  const insert = db.prepare(`
    INSERT INTO products(id, name, price_paise, inventory, active)
    VALUES(?, ?, ?, ?, 1)
    ON CONFLICT(id) DO UPDATE SET
      name = excluded.name,
      price_paise = excluded.price_paise,
      inventory = excluded.inventory,
      active = 1
  `);

  const tx = db.transaction(() => {
    for (const product of SEED_PRODUCTS) {
      insert.run(...product);
    }
  });

  tx();
  return SEED_PRODUCTS.length;
}

if (require.main === module) {
  const count = seedProducts();
  console.log(`Seeded ${count} products`);
}
