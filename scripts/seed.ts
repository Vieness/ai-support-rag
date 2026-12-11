// Deterministic synthetic data for a fictional Ukrainian electronics shop.
// All names, brands, phones and emails are invented. Timestamps are relative to now(),
// so order statuses always look plausible whenever the seed is loaded.

// Small seeded PRNG (mulberry32) so every run produces the same data.
function rng(seed: number): () => number {
  return () => {
    seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rand = rng(20261110);
const pick = <T,>(arr: readonly T[]): T => arr[Math.floor(rand() * arr.length)] as T;
const int = (min: number, max: number) => min + Math.floor(rand() * (max - min + 1));
const q = (v: unknown) => (v === null || v === undefined ? 'NULL' : `'${String(v).replace(/'/g, "''")}'`);

const FIRST_M = ['Олександр', 'Андрій', 'Дмитро', 'Максим', 'Богдан', 'Тарас', 'Іван', 'Сергій', 'Віталій', 'Остап', 'Назар', 'Ярослав'];
const FIRST_F = ['Олена', 'Марія', 'Ірина', 'Наталія', 'Оксана', 'Юлія', 'Катерина', "Мар'яна", 'Софія', 'Дарина', 'Анастасія', 'Христина'];
// Surnames that have the same form for men and women
const LAST = ['Коваленко', 'Бондаренко', 'Ткаченко', 'Шевчук', 'Мельник', 'Кравчук', 'Олійник', 'Поліщук', 'Савчук', 'Гнатюк', 'Лисенко', 'Руденко', 'Марченко', 'Козак', 'Петренко'];
const CITIES = ['Київ', 'Львів', 'Харків', 'Одеса', 'Дніпро', 'Вінниця', 'Запоріжжя', 'Івано-Франківськ', 'Тернопіль', 'Полтава', 'Чернігів', 'Ужгород'];
const TRANSLIT: Record<string, string> = { а: 'a', б: 'b', в: 'v', г: 'h', ґ: 'g', д: 'd', е: 'e', є: 'ie', ж: 'zh', з: 'z', и: 'y', і: 'i', ї: 'i', й: 'i', к: 'k', л: 'l', м: 'm', н: 'n', о: 'o', п: 'p', р: 'r', с: 's', т: 't', у: 'u', ф: 'f', х: 'kh', ц: 'ts', ч: 'ch', ш: 'sh', щ: 'shch', ь: '', ю: 'iu', я: 'ia', "'": '' };
const latin = (s: string) => s.toLowerCase().split('').map((ch) => TRANSLIT[ch] ?? ch).join('');

// Fictional brands: Voltix, Nordiq, Aurel, Kvant, Sonaro
type Product = [sku: string, name: string, category: string, price: number, warrantyMonths: number];
interface Customer { id: string; name: string; email: string; phone: string; city: string; telegram: boolean }

const PRODUCTS: Product[] = [
  ['PH-VLX-A15', 'Смартфон Voltix A15 128 ГБ', 'smartphones', 8999, 12],
  ['PH-VLX-A25', 'Смартфон Voltix A25 256 ГБ', 'smartphones', 12499, 12],
  ['PH-NRD-X1', 'Смартфон Nordiq X1 Pro 512 ГБ', 'smartphones', 27999, 24],
  ['PH-KVT-M3', 'Смартфон Kvant M3 64 ГБ', 'smartphones', 5499, 12],
  ['HP-SNR-B200', 'Бездротові навушники Sonaro Buds 200', 'headphones', 1899, 6],
  ['HP-SNR-ANC9', 'Навушники Sonaro ANC 9 з шумозаглушенням', 'headphones', 5799, 12],
  ['HP-VLX-PODS', 'Навушники Voltix Pods Lite', 'headphones', 1199, 6],
  ['LT-AUR-14', 'Ноутбук Aurel Book 14 16/512 ГБ', 'laptops', 32999, 24],
  ['LT-AUR-16P', 'Ноутбук Aurel Book 16 Pro 32/1024 ГБ', 'laptops', 54999, 24],
  ['LT-NRD-AIR', 'Ноутбук Nordiq Air 13 8/256 ГБ', 'laptops', 21999, 12],
  ['TB-VLX-T10', 'Планшет Voltix Tab 10 64 ГБ', 'tablets', 7999, 12],
  ['TB-NRD-T12', 'Планшет Nordiq Tab 12 256 ГБ', 'tablets', 18499, 12],
  ['SW-KVT-FIT', 'Фітнес-браслет Kvant Fit 4', 'wearables', 1499, 6],
  ['SW-NRD-W2', 'Смарт-годинник Nordiq Watch 2', 'wearables', 8499, 12],
  ['SW-VLX-W1', 'Смарт-годинник Voltix Watch 1', 'wearables', 3999, 12],
  ['TV-AUR-43', 'Телевізор Aurel 43" 4K', 'tv', 14999, 24],
  ['TV-AUR-55', 'Телевізор Aurel 55" 4K QLED', 'tv', 24999, 24],
  ['TV-KVT-32', 'Телевізор Kvant 32" HD', 'tv', 7499, 12],
  ['AC-VLX-CH65', 'Зарядний пристрій Voltix 65 Вт USB-C', 'accessories', 899, 6],
  ['AC-VLX-PB20', 'Павербанк Voltix 20000 мА·год', 'accessories', 1299, 6],
  ['AC-KVT-CBL', 'Кабель Kvant USB-C — USB-C 2 м', 'accessories', 299, 3],
  ['AC-NRD-CASE', 'Чохол Nordiq X1 Pro силіконовий', 'accessories', 499, 3],
  ['AC-SNR-SPK', 'Портативна колонка Sonaro Go', 'audio', 2299, 12],
  ['AC-SNR-SBAR', 'Саундбар Sonaro Bar 300', 'audio', 9999, 12],
  ['HM-KVT-VAC', 'Робот-пилосос Kvant Clean R5', 'home', 11999, 12],
  ['HM-AUR-AIR', 'Очищувач повітря Aurel Air 2', 'home', 6999, 12],
  ['GM-NRD-PAD', 'Геймпад Nordiq Play бездротовий', 'gaming', 1799, 6],
  ['GM-AUR-MON', 'Монітор Aurel 27" 165 Гц', 'gaming', 10999, 24],
  ['CM-VLX-CAM', 'Екшн-камера Voltix Cam 4K', 'cameras', 6499, 12],
  ['CM-KVT-WEB', 'Вебкамера Kvant HD 1080p', 'cameras', 1399, 6],
];

export function buildSeedSql(): string {
  const out: string[] = [];

  // Products
  out.push('INSERT INTO products (sku, name, category, price, warranty_months) VALUES');
  out.push(PRODUCTS.map(([sku, name, cat, price, w]) => `  (${q(sku)}, ${q(name)}, ${q(cat)}, ${price}, ${w})`).join(',\n') + ';');

  // Operators (demo accounts; emails on the reserved example.com domain)
  out.push(`INSERT INTO operators (email, name, role) VALUES
  ('admin@example.com', 'Адміністратор (демо)', 'admin'),
  ('operator1@example.com', 'Оператор Ірина (демо)', 'operator'),
  ('operator2@example.com', 'Оператор Тарас (демо)', 'operator');`);

  // Customers + identities
  const customers: Customer[] = [];
  for (let i = 0; i < 60; i++) {
    const female = rand() < 0.5;
    const first = pick(female ? FIRST_F : FIRST_M);
    const last = pick(LAST);
    const id = `00000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`;
    const email = `${latin(first)}.${latin(last)}${i}@example.com`;
    const phone = `+38099${String(1000000 + i * 7919).slice(-7)}`;
    customers.push({ id, name: `${first} ${last}`, email, phone, city: pick(CITIES), telegram: i < 40 });
  }
  out.push('INSERT INTO customers (id, display_name, email, phone, created_at) VALUES');
  out.push(customers.map((c) => `  (${q(c.id)}, ${q(c.name)}, ${q(c.email)}, ${q(c.phone)}, now() - interval '${int(70, 400)} days')`).join(',\n') + ';');

  out.push('INSERT INTO customer_identities (customer_id, channel, external_id, username) VALUES');
  out.push(customers.map((c, i) => c.telegram
    ? `  (${q(c.id)}, 'telegram', ${q(String(700000000 + i * 104729))}, ${q(latin(c.name.split(' ')[0] ?? '') + '_' + i)})`
    : `  (${q(c.id)}, 'email', ${q(c.email)}, NULL)`).join(',\n') + ';');

  // Orders: status follows order age; a few cancellations and returns
  const orderRows: string[] = [];
  const itemRows: string[] = [];
  for (let n = 0; n < 200; n++) {
    const orderId = 10001 + n;
    const c = pick(customers);
    // 30 min .. 60 days, skewed towards recent orders so many are still in transit
    const ageMin = 30 + Math.floor(60 * 24 * 60 * rand() ** 2.2);
    const ageDays = ageMin / 1440;
    let status: string;
    const roll = rand();
    if (roll < 0.05) status = 'cancelled';
    else if (ageDays > 10 && roll < 0.09) status = 'returned';
    else if (ageDays > 5 && roll < 0.12) status = 'return_requested';
    else if (ageDays < 0.5) status = pick(['new', 'paid']);
    else if (ageDays < 2) status = pick(['paid', 'packed', 'shipped']);
    else if (ageDays < 5) status = pick(['shipped', 'shipped', 'delivered']);
    else status = 'delivered';

    const payment = pick(['card', 'card', 'card', 'cash_on_delivery', 'installments']);
    const delivery = pick(['branch', 'branch', 'courier', 'parcel_locker', 'pickup']);
    const shippedStatuses = ['shipped', 'delivered', 'return_requested', 'returned'];
    const shipped = shippedStatuses.includes(status);
    const delivered = ['delivered', 'return_requested', 'returned'].includes(status);
    const shipAfterMin = Math.min(ageMin - 10, int(120, 2 * 1440));
    const deliverAfterMin = Math.min(ageMin - 5, shipAfterMin + int(1440, 3 * 1440));
    const tracking = shipped && delivery !== 'pickup' ? `TRK${String(5000000000 + orderId * 7717).slice(0, 10)}` : null;

    // 1-3 distinct products; accessories are frequent add-ons
    const count = int(1, 3);
    const chosen = new Map<string, { p: Product; qty: number }>();
    while (chosen.size < count) {
      const p = rand() < 0.35 ? pick(PRODUCTS.filter((x) => x[2] === 'accessories')) : pick(PRODUCTS);
      chosen.set(p[0], { p, qty: p[2] === 'accessories' ? int(1, 2) : 1 });
    }
    let total = 0;
    for (const { p, qty } of chosen.values()) {
      total += p[3] * qty;
      itemRows.push(`  (${orderId}, ${q(p[0])}, ${qty}, ${p[3]})`);
    }

    orderRows.push(`  (${orderId}, ${q(c.id)}, ${q(status)}, ${total}, ${q(payment)}, ${q(delivery)}, ${q(delivery === 'pickup' ? 'Київ' : c.city)}, ${q(tracking)}, ` +
      `now() - interval '${ageMin} minutes', ` +
      `${shipped ? `now() - interval '${ageMin - shipAfterMin} minutes'` : 'NULL'}, ` +
      `${delivered ? `now() - interval '${Math.max(ageMin - deliverAfterMin, 1)} minutes'` : 'NULL'})`);
  }
  out.push('INSERT INTO orders (id, customer_id, status, total, payment_method, delivery_method, delivery_city, tracking_number, created_at, shipped_at, delivered_at) VALUES');
  out.push(orderRows.join(',\n') + ';');
  out.push('INSERT INTO order_items (order_id, sku, qty, unit_price) VALUES');
  out.push(itemRows.join(',\n') + ';');
  out.push("SELECT setval(pg_get_serial_sequence('orders', 'id'), (SELECT max(id) FROM orders));");

  return out.join('\n');
}
