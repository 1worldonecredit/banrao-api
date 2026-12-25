const crypto = require("crypto");

let commerceSchemaPromise = null;

function ensureCommerceVoiceSchema(pgPool) {
  if (!commerceSchemaPromise) {
    commerceSchemaPromise = pgPool
      .query(`
        ALTER TABLE shops
          ADD COLUMN IF NOT EXISTS story_text TEXT,
          ADD COLUMN IF NOT EXISTS total_tables INT DEFAULT 0,
          ADD COLUMN IF NOT EXISTS available_tables INT DEFAULT 0;
        ALTER TABLE shop_menu_items
          ADD COLUMN IF NOT EXISTS barcode VARCHAR(80);
        CREATE TABLE IF NOT EXISTS cyrus_voice_orders (
          voice_order_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
          order_ref VARCHAR(40) UNIQUE NOT NULL,
          shop_id UUID NOT NULL,
          shop_name VARCHAR(200),
          buyer_account_id UUID NOT NULL,
          buyer_name VARCHAR(180),
          fulfillment_type VARCHAR(30) NOT NULL DEFAULT 'PICKUP',
          items_json JSONB NOT NULL DEFAULT '[]'::jsonb,
          subtotal_amount NUMERIC(12,2) NOT NULL DEFAULT 0,
          party_size INT,
          scheduled_time_text VARCHAR(160),
          receiver_name VARCHAR(160),
          delivery_address TEXT,
          delivery_lat DOUBLE PRECISION,
          delivery_lng DOUBLE PRECISION,
          payment_method VARCHAR(40) DEFAULT 'PAY_AT_SHOP',
          note TEXT,
          status VARCHAR(30) NOT NULL DEFAULT 'CONFIRMED',
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
      `)
      .catch((err) => {
        console.error("[ensureCommerceVoiceSchema] warning:", err.message);
      });
  }
  return commerceSchemaPromise;
}

// คำนวณระยะทางจริงเป็น กิโลเมตร (Haversine)
function calcDistanceKm(lat1, lng1, lat2, lng2) {
  const a1 = Number(lat1);
  const o1 = Number(lng1);
  const a2 = Number(lat2);
  const o2 = Number(lng2);
  if ([a1, o1, a2, o2].some((v) => !Number.isFinite(v) || v === 0)) return null;
  const R = 6371;
  const dLat = ((a2 - a1) * Math.PI) / 180;
  const dLng = ((o2 - o1) * Math.PI) / 180;
  const s1 = Math.sin(dLat / 2);
  const s2 = Math.sin(dLng / 2);
  const h =
    s1 * s1 +
    Math.cos((a1 * Math.PI) / 180) *
      Math.cos((a2 * Math.PI) / 180) *
      s2 *
      s2;
  const km = 2 * R * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
  return Math.round(km * 100) / 100;
}

function formatOperatingHours(opHours) {
  if (!opHours) return "สอบถามเวลาเปิด-ปิดกับร้าน";
  if (typeof opHours === "string") return opHours;
  if (opHours.open && opHours.close) return `${opHours.open} - ${opHours.close}`;
  if (opHours.open_time && opHours.close_time) return `${opHours.open_time} - ${opHours.close_time}`;
  return "เปิดให้บริการทุกวัน";
}

// ค้นหาร้านค้าในระบบพร้อมรายละเอียดครบ (สตอรี่, โต๊ะว่าง, คิวจริง, รีวิว, เมนูพร้อมภาพ, ระยะทาง กม.)
async function searchShopsWithDetails(
  pgPool,
  { keyword = "", categoryHint = "", userLat = null, userLng = null, limit = 8 } = {}
) {
  await ensureCommerceVoiceSchema(pgPool);

  const shopsRes = await pgPool.query(`
    SELECT s.shop_id, s.shop_name, s.description, s.story_text,
           s.logo_url, s.cover_image_url, s.address, s.lat, s.lng, s.phone,
           s.operating_hours, s.has_dine_in, s.has_delivery,
           COALESCE(s.total_tables, 0)::int AS total_tables,
           COALESCE(s.available_tables, 0)::int AS available_tables,
           s.status,
           COALESCE(mst.name_th, 'ร้านค้าชุมชน') AS shop_type_name,
           COALESCE(mst.code, 'GENERAL') AS shop_type_code,
           COALESCE((
             SELECT ROUND(AVG(r.rating_overall)::numeric, 1)
             FROM shop_reviews r WHERE r.shop_id = s.shop_id
           ), 0)::float AS rating_avg,
           COALESCE((
             SELECT COUNT(*)::int FROM shop_reviews r WHERE r.shop_id = s.shop_id
           ), 0)::int AS review_count,
           COALESCE((
             SELECT COUNT(*)::int FROM shop_orders o
             WHERE o.shop_id = s.shop_id
               AND o.status IN ('PENDING', 'ACCEPTED', 'PREPARING', 'PACKING', 'READY_FOR_PICKUP')
               AND o.created_at >= NOW() - INTERVAL '12 hours'
           ), 0)::int AS active_queue_count
    FROM shops s
    LEFT JOIN master_shop_types mst ON mst.shop_type_id = s.shop_type_id
    WHERE COALESCE(UPPER(s.status), 'APPROVED') NOT IN ('REJECTED', 'SUSPENDED', 'DELETED', 'BANNED')
    ORDER BY s.created_at DESC
    LIMIT 60
  `);

  const rawShops = shopsRes.rows || [];
  if (rawShops.length === 0) return [];

  const shopIds = rawShops.map((s) => s.shop_id);

  // ดึงเมนูสินค้าทั้งหมดของร้านเหล่านี้พร้อมรูปภาพและบาร์โค้ด
  const itemsRes = await pgPool.query(
    `SELECT item_id, shop_id, item_name, description, price::float AS price,
            image_url, is_available, allow_dine_in, allow_pickup, allow_delivery, barcode
     FROM shop_menu_items
     WHERE shop_id = ANY($1::uuid[])
       AND COALESCE(is_available, TRUE) = TRUE
     ORDER BY created_at ASC`,
    [shopIds]
  );

  // ดึงรีวิวล่าสุดของแต่ละร้าน
  const reviewsRes = await pgPool.query(
    `SELECT shop_id, rating_overall::float AS rating, comment, created_at
     FROM shop_reviews
     WHERE shop_id = ANY($1::uuid[])
     ORDER BY created_at DESC
     LIMIT 60`,
    [shopIds]
  );

  // ดึงภาพแกลเลอรีของร้าน
  const galleryRes = await pgPool.query(
    `SELECT shop_id, image_url FROM shop_galleries
     WHERE shop_id = ANY($1::uuid[])
     ORDER BY sort_order ASC, created_at ASC`,
    [shopIds]
  );

  const itemsByShop = {};
  for (const it of itemsRes.rows || []) {
    if (!itemsByShop[it.shop_id]) itemsByShop[it.shop_id] = [];
    itemsByShop[it.shop_id].push(it);
  }

  const reviewsByShop = {};
  for (const rv of reviewsRes.rows || []) {
    if (!reviewsByShop[rv.shop_id]) reviewsByShop[rv.shop_id] = [];
    if (reviewsByShop[rv.shop_id].length < 3) reviewsByShop[rv.shop_id].push(rv);
  }

  const galleryByShop = {};
  for (const g of galleryRes.rows || []) {
    if (!galleryByShop[g.shop_id]) galleryByShop[g.shop_id] = [];
    if (galleryByShop[g.shop_id].length < 4) galleryByShop[g.shop_id].push(g.image_url);
  }

  const enriched = rawShops.map((s) => {
    const distanceKm = calcDistanceKm(userLat, userLng, s.lat, s.lng);
    const items = itemsByShop[s.shop_id] || [];
    const gallery = galleryByShop[s.shop_id] || [];
    const coverImage =
      s.cover_image_url ||
      gallery[0] ||
      items.find((i) => i.image_url)?.image_url ||
      s.logo_url ||
      "";
    const mapUrl =
      s.lat && s.lng
        ? `https://www.google.com/maps/dir/?api=1&destination=${s.lat},${s.lng}`
        : null;

    return {
      shop_id: s.shop_id,
      shop_name: s.shop_name,
      shop_type_name: s.shop_type_name,
      shop_type_code: s.shop_type_code,
      story: s.story_text || s.description || "ร้านค้าคุณภาพประจำชุมชนบ้านเรา",
      description: s.description || "",
      cover_image_url: coverImage,
      logo_url: s.logo_url || "",
      gallery_urls: gallery,
      address: s.address || "",
      phone: s.phone || "",
      lat: s.lat,
      lng: s.lng,
      map_url: mapUrl,
      distance_km: distanceKm,
      operating_hours_text: formatOperatingHours(s.operating_hours),
      has_dine_in: Boolean(s.has_dine_in),
      has_delivery: Boolean(s.has_delivery),
      total_tables: s.total_tables,
      available_tables: s.available_tables,
      rating_avg: s.rating_avg,
      review_count: s.review_count,
      recent_reviews: reviewsByShop[s.shop_id] || [],
      active_queue_count: s.active_queue_count,
      estimated_wait_minutes: s.active_queue_count > 0 ? s.active_queue_count * 7 : 5,
      menu_items: items.slice(0, 15),
      menu_count: items.length,
    };
  });

  // กรองตามคำค้นหา (ชื่อร้าน / ประเภทร้าน / สตอรี่ / ชื่อเมนูสินค้า)
  const kw = String(keyword || "").trim().toLowerCase();
  const cat = String(categoryHint || "").trim().toLowerCase();
  const searchTerms = `${kw} ${cat}`
    .replace(/(ค้นหา|หาร้าน|แนะนำ|อยากกิน|อยากซื้อ|ใกล้ฉัน|แถวนี้|ร้าน|หน่อย|ค่ะ|ครับ)/g, " ")
    .trim()
    .split(/\s+/)
    .filter((w) => w.length >= 2);

  let matched = enriched;
  if (searchTerms.length > 0) {
    const scored = enriched
      .map((s) => {
        const hay = [
          s.shop_name,
          s.shop_type_name,
          s.story,
          s.description,
          ...s.menu_items.map((m) => `${m.item_name} ${m.description || ""}`),
        ]
          .join(" ")
          .toLowerCase();
        let score = 0;
        for (const t of searchTerms) {
          if (s.shop_name.toLowerCase().includes(t)) score += 5;
          if (s.shop_type_name.toLowerCase().includes(t)) score += 4;
          if (hay.includes(t)) score += 2;
        }
        return { shop: s, score };
      })
      .filter((x) => x.score > 0);

    if (scored.length > 0) {
      scored.sort((a, b) => {
        if (b.score !== a.score) return b.score - a.score;
        const da = a.shop.distance_km ?? 9999;
        const db = b.shop.distance_km ?? 9999;
        return da - db;
      });
      matched = scored.map((x) => x.shop);
    }
  } else {
    matched.sort((a, b) => (a.distance_km ?? 9999) - (b.distance_km ?? 9999));
  }

  return matched.slice(0, limit);
}

// บันทึกคำสั่งซื้อ / จองโต๊ะ / นัดรับเองผ่านเสียงไซรัส
async function createCyrusVoiceOrder(pgPool, payload) {
  await ensureCommerceVoiceSchema(pgPool);
  const orderRef = `CYR-${Date.now().toString().slice(-6)}-${crypto.randomBytes(2).toString("hex").toUpperCase()}`;
  const items = Array.isArray(payload.items) ? payload.items : [];
  const subtotal = items.reduce(
    (sum, it) => sum + Number(it.price || 0) * Math.max(1, Number(it.quantity || 1)),
    0
  );

  const fulfillment = ["PICKUP", "DELIVERY", "DINE_IN"].includes(
    String(payload.fulfillment_type || "").toUpperCase()
  )
    ? String(payload.fulfillment_type).toUpperCase()
    : "PICKUP";

  const ins = await pgPool.query(
    `INSERT INTO cyrus_voice_orders (
       order_ref, shop_id, shop_name, buyer_account_id, buyer_name,
       fulfillment_type, items_json, subtotal_amount, party_size,
       scheduled_time_text, receiver_name, delivery_address,
       delivery_lat, delivery_lng, payment_method, note, status
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,'CONFIRMED')
     RETURNING *`,
    [
      orderRef,
      payload.shop_id,
      payload.shop_name || "",
      payload.buyer_account_id,
      payload.buyer_name || "",
      fulfillment,
      JSON.stringify(items),
      subtotal,
      payload.party_size ? parseInt(payload.party_size, 10) : null,
      payload.scheduled_time_text || null,
      payload.receiver_name || payload.buyer_name || null,
      payload.delivery_address || null,
      payload.delivery_lat ?? null,
      payload.delivery_lng ?? null,
      payload.payment_method || "PAY_AT_SHOP",
      payload.note || null,
    ]
  );

  // หากเป็นการจองโต๊ะทานที่ร้านและร้านมีข้อมูลโต๊ะว่าง ให้หักโต๊ะว่าง 1 โต๊ะอัตโนมัติ
  if (fulfillment === "DINE_IN" && payload.shop_id) {
    try {
      await pgPool.query(
        `UPDATE shops SET available_tables = GREATEST(0, COALESCE(available_tables, 0) - 1)
         WHERE shop_id = $1 AND COALESCE(available_tables, 0) > 0`,
        [payload.shop_id]
      );
    } catch {}
  }

  return ins.rows[0];
}

module.exports = {
  ensureCommerceVoiceSchema,
  searchShopsWithDetails,
  createCyrusVoiceOrder,
};
