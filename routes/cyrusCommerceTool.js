const crypto = require("crypto");

let commerceSchemaPromise = null;
let rawCatalogCache = { data: null, expiresAt: 0 };
let ridersCache = { rows: [], expiresAt: 0 };

function ensureCommerceVoiceSchema(pgPool) {
  if (!commerceSchemaPromise) {
    commerceSchemaPromise = pgPool
      .query(`
        ALTER TABLE shops
          ADD COLUMN IF NOT EXISTS story_text TEXT,
          ADD COLUMN IF NOT EXISTS total_tables INT DEFAULT 0,
          ADD COLUMN IF NOT EXISTS available_tables INT DEFAULT 0;
        ALTER TABLE shop_menu_items
          ADD COLUMN IF NOT EXISTS barcode VARCHAR(80),
          ADD COLUMN IF NOT EXISTS stock_qty INT,
          ADD COLUMN IF NOT EXISTS quality_grade VARCHAR(80),
          ADD COLUMN IF NOT EXISTS quality_note TEXT;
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
          delivery_fee_amount NUMERIC(12,2) NOT NULL DEFAULT 0,
          buyer_service_fee NUMERIC(12,2) NOT NULL DEFAULT 0,
          tip_amount NUMERIC(12,2) NOT NULL DEFAULT 0,
          grand_total_amount NUMERIC(12,2) NOT NULL DEFAULT 0,
          delivery_feasibility_json JSONB,
          queue_no_assigned INT,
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
        ALTER TABLE cyrus_voice_orders
          ADD COLUMN IF NOT EXISTS delivery_fee_amount NUMERIC(12,2) NOT NULL DEFAULT 0,
          ADD COLUMN IF NOT EXISTS buyer_service_fee NUMERIC(12,2) NOT NULL DEFAULT 0,
          ADD COLUMN IF NOT EXISTS tip_amount NUMERIC(12,2) NOT NULL DEFAULT 0,
          ADD COLUMN IF NOT EXISTS grand_total_amount NUMERIC(12,2) NOT NULL DEFAULT 0,
          ADD COLUMN IF NOT EXISTS delivery_feasibility_json JSONB,
          ADD COLUMN IF NOT EXISTS queue_no_assigned INT;
      `)
      .catch((err) => {
        console.error("[ensureCommerceVoiceSchema] warning:", err.message);
      });
  }
  return commerceSchemaPromise;
}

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

// คำนวณความคล้ายของคำไทย (แก้เคสไมค์ฟังเพี้ยน เช่น "สเต็กยายมา" -> "สเต็กยายมัท")
function thaiSimilarityScore(queryText, targetText) {
  const a = String(queryText || "").toLowerCase().replace(/[^ก-๙a-z0-9]/g, "");
  const b = String(targetText || "").toLowerCase().replace(/[^ก-๙a-z0-9]/g, "");
  if (a.length < 2 || b.length < 2) return 0;
  if (b.includes(a)) return 10;
  let hits = 0;
  const total = Math.max(1, a.length - 1);
  for (let i = 0; i < a.length - 1; i++) {
    const bi = a.slice(i, i + 2);
    if (b.includes(bi)) hits++;
  }
  const ratio = hits / total;
  return ratio >= 0.45 ? Math.round(ratio * 8) : 0;
}

// โหลดค่าจัดส่ง + รัศมี + ร้านค้า + เมนู + รีวิว + แกลเลอรี พร้อมกันทีเดียว (Promise.all) + แคช 45 วินาที
async function loadCachedRawCatalog(pgPool) {
  const now = Date.now();
  if (rawCatalogCache.data && now < rawCatalogCache.expiresAt) {
    return rawCatalogCache.data;
  }

  await ensureCommerceVoiceSchema(pgPool);

  const [feeRes, radRes, shopsRes, itemsRes, reviewsRes, galleryRes] = await Promise.all([
    pgPool
      .query(
        `SELECT delivery_base_fee, delivery_per_km_fee, buyer_service_fee,
                sla_prep_minutes, sla_pack_minutes
         FROM sys_shop_fee_settings
         ORDER BY setting_id DESC LIMIT 1`
      )
      .catch(() => ({ rows: [] })),
    pgPool
      .query(
        `SELECT default_radius_km, food_radius_km, freight_radius_km
         FROM sys_shipper_settings LIMIT 1`
      )
      .catch(() => ({ rows: [] })),
    pgPool.query(`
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
    `),
    pgPool.query(`
      SELECT item_id, shop_id, item_name, description, price::float AS price,
             image_url, is_available, allow_dine_in, allow_pickup, allow_delivery,
             barcode, stock_qty, quality_grade, quality_note, weight_grams
      FROM shop_menu_items
      WHERE COALESCE(is_available, TRUE) = TRUE
      ORDER BY created_at ASC
      LIMIT 600
    `),
    pgPool
      .query(
        `SELECT shop_id, rating_overall::float AS rating, comment, created_at
         FROM shop_reviews
         ORDER BY created_at DESC LIMIT 120`
      )
      .catch(() => ({ rows: [] })),
    pgPool
      .query(
        `SELECT shop_id, image_url
         FROM shop_galleries
         ORDER BY sort_order ASC, created_at ASC LIMIT 240`
      )
      .catch(() => ({ rows: [] })),
  ]);

  const f = feeRes.rows?.[0] || {};
  const rad = radRes.rows?.[0] || {};
  const feeCfg = {
    base_fee: Number(f.delivery_base_fee ?? 20),
    per_km_fee: Number(f.delivery_per_km_fee ?? 8),
    buyer_service_fee: Number(f.buyer_service_fee ?? 0),
    sla_prep_minutes: Number(f.sla_prep_minutes ?? 10),
    sla_pack_minutes: Number(f.sla_pack_minutes ?? 5),
    food_radius_km: Number(rad.food_radius_km) > 0 ? Number(rad.food_radius_km) : 10,
    default_radius_km: Number(rad.default_radius_km) > 0 ? Number(rad.default_radius_km) : 15,
    freight_radius_km: Number(rad.freight_radius_km) > 0 ? Number(rad.freight_radius_km) : 30,
  };

  const itemsByShop = {};
  for (const it of itemsRes.rows || []) {
    if (!itemsByShop[it.shop_id]) itemsByShop[it.shop_id] = [];
    itemsByShop[it.shop_id].push({
      item_id: it.item_id,
      shop_id: it.shop_id,
      item_name: it.item_name,
      description: it.description || "",
      price: Number(it.price || 0),
      image_url: it.image_url || "",
      allow_dine_in: it.allow_dine_in !== false,
      allow_pickup: it.allow_pickup !== false,
      allow_delivery: it.allow_delivery !== false,
      barcode: it.barcode || "",
      stock_qty: it.stock_qty !== null && it.stock_qty !== undefined ? Number(it.stock_qty) : null,
      stock_label:
        it.stock_qty !== null && it.stock_qty !== undefined
          ? Number(it.stock_qty) > 0
            ? `คงเหลือ ${it.stock_qty} ชิ้น`
            : "สินค้าหมดชั่วคราว"
          : "มีสินค้าพร้อมจำหน่าย",
      quality_grade: it.quality_grade || "มาตรฐานคัดสรรชุมชน",
      quality_note: it.quality_note || it.description || "สดใหม่ ทำตามออเดอร์",
      weight_grams: it.weight_grams || null,
    });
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

  const data = {
    feeCfg,
    rawShops: shopsRes.rows || [],
    itemsByShop,
    reviewsByShop,
    galleryByShop,
  };

  rawCatalogCache = { data, expiresAt: now + 45000 };
  return data;
}

// ตรวจจำนวนไรเดอร์ที่ออนไลน์จริงในพื้นที่ (แคช 30 วินาที)
async function countOnlineRidersNear(pgPool, shopLat, shopLng, maxRadiusKm = 15) {
  try {
    const now = Date.now();
    let allOnline = ridersCache.rows;
    if (now >= ridersCache.expiresAt) {
      const res = await pgPool.query(
        `SELECT shipper_id,
                COALESCE(live_lat, current_lat) AS lat,
                COALESCE(live_lng, current_lng) AS lng
         FROM shipper_profiles
         WHERE COALESCE(is_online, FALSE) = TRUE
           AND COALESCE(UPPER(approval_status), 'APPROVED') = 'APPROVED'`
      );
      allOnline = res.rows || [];
      ridersCache = { rows: allOnline, expiresAt: now + 30000 };
    }
    if (!shopLat || !shopLng) {
      return { total_online: allOnline.length, nearby_online: allOnline.length };
    }
    const nearby = allOnline.filter((r) => {
      const d = calcDistanceKm(shopLat, shopLng, r.lat, r.lng);
      return d === null || d <= maxRadiusKm;
    });
    return { total_online: allOnline.length, nearby_online: nearby.length };
  } catch {
    return { total_online: 0, nearby_online: 0 };
  }
}

// วิเคราะห์ความอ่อนไหวของสินค้าครบทั้ง 4 กลุ่ม (กาแฟเย็น/ไอศกรีม, อาหารร้อน/ก๋วยเตี๋ยว, อาหารสด, ของแห้ง/ของใช้)
function classifyItemsSensitivity(items = [], shopTypeName = "", shopName = "") {
  const combined = [
    ...items.map((i) => `${i.item_name || ""} ${i.description || ""}`),
    shopTypeName,
    shopName,
  ]
    .join(" ")
    .toLowerCase();

  if (
    /(กาแฟ|คาเฟ่|เอสเปรสโซ|อเมริกาโน|ลาเต้|คาปูชิโน|มัทฉะ|ชาเย็น|ชาเขียว|ชาไทย|ชานม|ไข่มุก|โกโก้|นมเย็น|น้ำปั่น|สมูทตี้|ไอศกรีม|ไอติม|บิงซู|น้ำแข็งไส|coffee|cafe|ice)/i.test(
      combined
    )
  ) {
    return {
      group: "COLD_MELTING",
      label: "เครื่องดื่มเย็น / กาแฟ / ของละลายง่าย",
      safe_km: 3.5,
      max_km: 8,
      advice: "แนะนำให้แจ้งร้านแยกน้ำแข็งและแยกช็อตกาแฟ เพื่อไม่ให้น้ำแข็งละลายจนเสียรสชาติค่ะ",
    };
  }

  if (
    /(ก๋วยเตี๋ยว|บะหมี่|ราเมง|เย็นตาโฟ|สุกี้|ต้มยำ|ต้มแซ่บ|แกง|สเต็ก|ของทอด|ไก่ทอด|เฟรนช์ฟราย|หมูกระทะ|ชาบู)/i.test(
      combined
    )
  ) {
    return {
      group: "HOT_SOUP_CRISPY",
      label: "อาหารร้อน / เมนูเส้น / ของทอด",
      safe_km: 5,
      max_km: 12,
      advice: "แนะนำให้แจ้งร้านแยกน้ำซุปหรือแยกซอส เพื่อให้เส้นไม่อืดและยังคงความอร่อยค่ะ",
    };
  }

  if (/(อาหาร|ข้าว|ส้มตำ|ยำ|กะเพรา|ผัด|กับข้าว|ผลไม้|ผักสด|เนื้อสด)/i.test(combined)) {
    return {
      group: "FRESH_FOOD",
      label: "อาหารสด / อาหารปรุงสุก",
      safe_km: 6,
      max_km: 15,
      advice: "จัดส่งได้ตามปกติ แต่อาจใช้เวลารอตามระยะทางและคิวร้านค่ะ",
    };
  }

  return {
    group: "DRY_GENERAL",
    label: "สินค้าทั่วไป / ของชำ / ของใช้",
    safe_km: 15,
    max_km: 30,
    advice: "สินค้าทนต่อการขนส่ง สามารถจัดส่งในระยะไกลได้ค่ะ",
  };
}

// ประเมินความเป็นไปได้ในการจัดส่งครบทุกเงื่อนไข (ร้านรองรับ, สินค้าห้ามส่ง, ระยะทางเทียบความอ่อนไหว, GPS, ไรเดอร์ออนไลน์)
function evaluateDeliveryFeasibility({
  shop,
  items = [],
  feeCfg,
  ridersInfo = { total_online: 0, nearby_online: 0 },
}) {
  if (!shop) {
    return {
      level: "UNKNOWN",
      can_deliver: false,
      headline: "ยังไม่ได้เลือกร้านค้า",
      reasons: [],
      suggestion: "กรุณาเลือกร้านค้าก่อนนะคะ",
    };
  }

  const sensitivity = classifyItemsSensitivity(items, shop.shop_type_name, shop.shop_name);
  const distKm = shop.distance_km !== null && shop.distance_km !== undefined ? Number(shop.distance_km) : null;
  const estMins = Number(shop.estimated_delivery_minutes || 25);
  const systemMaxRadius =
    sensitivity.group === "DRY_GENERAL"
      ? Number(feeCfg?.freight_radius_km || 30)
      : Number(feeCfg?.food_radius_km || 10);
  const effectiveMaxKm = Math.min(sensitivity.max_km, systemMaxRadius);

  const reasons = [];
  let level = "FEASIBLE"; // FEASIBLE | RISKY_WITH_ADVICE | NOT_RECOMMENDED
  let canDeliver = true;
  let suggestion = sensitivity.advice;

  // 1) เช็กว่าร้านและสินค้าอนุญาตจัดส่งหรือไม่
  if (!shop.has_delivery) {
    return {
      level: "NOT_RECOMMENDED",
      can_deliver: false,
      sensitivity_group: sensitivity.group,
      sensitivity_label: sensitivity.label,
      distance_km: distKm,
      estimated_minutes: estMins,
      nearby_riders: ridersInfo.nearby_online,
      headline: "ร้านนี้ยังไม่เปิดบริการจัดส่ง",
      reasons: [`ร้าน${shop.shop_name}รองรับเฉพาะการมารับเองที่ร้านหรือนั่งทานที่ร้านค่ะ`],
      suggestion: "แนะนำให้สั่งแบบมารับเองที่ร้าน หรือให้ไซรัสนำทางไปที่ร้านแทนนะคะ",
    };
  }

  const nonDeliverableItems = (items || []).filter((i) => i.allow_delivery === false);
  if (nonDeliverableItems.length > 0) {
    level = "NOT_RECOMMENDED";
    canDeliver = false;
    reasons.push(
      `สินค้า "${nonDeliverableItems.map((x) => x.item_name).join(", ")}" ไม่รองรับบริการจัดส่ง`
    );
  }

  // 2) เช็กความเป็นไปได้จากระยะทางเทียบกับความอ่อนไหวของสินค้า
  if (distKm !== null) {
    if (distKm > effectiveMaxKm) {
      level = "NOT_RECOMMENDED";
      reasons.push(
        `ระยะทาง ${distKm} กม. ไกลเกินระยะที่เหมาะสมสำหรับ${sensitivity.label} (แนะนำไม่เกิน ${effectiveMaxKm} กม.)`
      );
      if (sensitivity.group === "COLD_MELTING") {
        reasons.push(`ใช้เวลาส่งประมาณ ${estMins} นาที น้ำแข็งจะละลายเกือบหมดและกาแฟหรือเครื่องดื่มจะเสียรสชาติค่ะ`);
        suggestion = "ไม่แนะนำให้จัดส่งระยะนี้ค่ะ แนะนำให้ไซรัสช่วยหาร้านกาแฟที่ใกล้กว่า หรือเปลี่ยนเป็นแวะรับเองที่ร้านนะคะ";
      } else {
        reasons.push(`ค่าจัดส่งจะสูง (ประมาณ ฿${shop.estimated_delivery_fee}) และใช้เวลานาน ~${estMins} นาที`);
        suggestion = "ระยะทางค่อนข้างไกลและเกินรัศมีปกติ แนะนำให้มารับเองหรือเลือกร้านใกล้เคียงแทนค่ะ";
      }
    } else if (distKm > sensitivity.safe_km || (sensitivity.group === "COLD_MELTING" && estMins > 22)) {
      if (level === "FEASIBLE") level = "RISKY_WITH_ADVICE";
      reasons.push(
        `ระยะทาง ${distKm} กม. (ใช้เวลาส่งประมาณ ${estMins} นาที) อยู่ในเกณฑ์ส่งได้แต่เริ่มมีความเสี่ยงสำหรับ${sensitivity.label}`
      );
      if (sensitivity.group === "COLD_MELTING") {
        reasons.push("น้ำแข็งอาจเริ่มละลายระหว่างทาง ทำให้รสชาติจืดลงได้");
      } else if (sensitivity.group === "HOT_SOUP_CRISPY") {
        reasons.push("ความร้อนหรือความกรอบของอาหารอาจลดลงเล็กน้อยระหว่างขนส่ง");
      }
    } else {
      reasons.push(`ระยะทาง ${distKm} กม. ใกล้และเหมาะสมมากสำหรับ${sensitivity.label} (ถึงใน ~${estMins} นาที)`);
    }
  } else {
    reasons.push("ยังไม่มีพิกัด GPS ของคุณ จึงประเมินระยะทางแม่นยำไม่ได้ แนะนำให้กดค้นหาตำแหน่งก่อนนะคะ");
    if (level === "FEASIBLE") level = "RISKY_WITH_ADVICE";
  }

  // 3) เช็กไรเดอร์ออนไลน์จริงในระบบ
  if (ridersInfo.nearby_online === 0) {
    if (level === "FEASIBLE") level = "RISKY_WITH_ADVICE";
    reasons.push("ขณะนี้ยังไม่พบไรเดอร์ออนไลน์ในระยะใกล้ (อาจต้องรอรับงานนานกว่าปกติ หรือร้านอาจต้องจัดส่งเอง)");
  } else {
    reasons.push(`มีไรเดอร์ออนไลน์พร้อมรับงานในพื้นที่ ${ridersInfo.nearby_online} คน`);
  }

  const headlineMap = {
    FEASIBLE: "จัดส่งได้สะดวก เหมาะสมมากค่ะ",
    RISKY_WITH_ADVICE: "จัดส่งได้ แต่มีข้อควรระวังเรื่องคุณภาพสินค้าค่ะ",
    NOT_RECOMMENDED: "ไม่แนะนำให้จัดส่งในระยะนี้ค่ะ",
  };

  return {
    level,
    can_deliver: canDeliver,
    sensitivity_group: sensitivity.group,
    sensitivity_label: sensitivity.label,
    distance_km: distKm,
    estimated_minutes: estMins,
    nearby_riders: ridersInfo.nearby_online,
    headline: headlineMap[level],
    reasons,
    suggestion,
  };
}

// สร้างใบสรุปยอดการหักเงินพร้อมคำอธิบาย "ทำไมต้องหัก" ครบทุกบรรทัด
function buildDeductionSummary({
  items = [],
  shop = null,
  fulfillmentType = "DELIVERY",
  tipAmount = 0,
  feeCfg = { base_fee: 20, per_km_fee: 8, buyer_service_fee: 0 },
}) {
  const subtotal = items.reduce(
    (sum, it) => sum + Number(it.price || 0) * Math.max(1, Number(it.quantity || 1)),
    0
  );
  const cleanFulfill = String(fulfillmentType || "PICKUP").toUpperCase();
  const isDelivery = cleanFulfill === "DELIVERY";
  const deliveryFee = isDelivery ? Number(shop?.estimated_delivery_fee ?? feeCfg.base_fee ?? 0) : 0;
  const serviceFee = Number(feeCfg?.buyer_service_fee ?? 0);
  const tip = isDelivery ? Math.max(0, Number(tipAmount || 0)) : 0;
  const grandTotal = Math.round((subtotal + deliveryFee + serviceFee + tip) * 100) / 100;

  const lines = [
    {
      key: "SUBTOTAL",
      label: `ค่าอาหาร/สินค้า (${items.reduce((s, i) => s + Number(i.quantity || 1), 0)} รายการ)`,
      amount: subtotal,
      why: "ชำระเป็นค่าสินค้า/อาหารให้ร้านค้า (หากจ่ายผ่าน Banrao Wallet ระบบจะคุ้มครองยอดจนกว่าคุณจะได้รับสินค้าครบถ้วนค่ะ)",
    },
  ];

  if (isDelivery) {
    const distNote =
      shop?.distance_km !== null && shop?.distance_km !== undefined
        ? `คำนวณจากค่าเริ่มต้น ฿${feeCfg.base_fee} + ระยะทาง ${shop.distance_km} กม. (กม.ละ ฿${feeCfg.per_km_fee})`
        : `อัตราเริ่มต้น ฿${feeCfg.base_fee}`;
    lines.push({
      key: "DELIVERY_FEE",
      label: "ค่าบริการจัดส่ง",
      amount: deliveryFee,
      why: `${distNote} เพื่อให้คุ้มค่าน้ำมันและเวลาเดินทางของพี่ไรเดอร์ค่ะ`,
    });
  }

  if (serviceFee > 0) {
    lines.push({
      key: "SERVICE_FEE",
      label: "ค่าบริการดูแลระบบ",
      amount: serviceFee,
      why: "ใช้ดูแลระบบแพลตฟอร์มบ้านเราและคุ้มครองความปลอดภัยของคำสั่งซื้อค่ะ",
    });
  }

  if (isDelivery) {
    lines.push({
      key: "TIP",
      label: "ทิปกำลังใจไรเดอร์",
      amount: tip,
      why: tip > 0
        ? "คุณเลือกให้เพิ่มเป็นกำลังใจพี่ไรเดอร์ ยอดนี้ส่งตรงถึงคนขับ 100% ไม่หักค่าธรรมเนียมค่ะ"
        : "ไม่บังคับค่ะ (สามารถเพิ่มทิป 10–50 บาท หรือไม่ให้ก็ได้ตามสะดวก)",
    });
  }

  return {
    fulfillment_type: cleanFulfill,
    subtotal_amount: subtotal,
    delivery_fee_amount: deliveryFee,
    buyer_service_fee: serviceFee,
    tip_amount: tip,
    grand_total_amount: grandTotal,
    lines,
  };
}

async function searchShopsWithDetails(
  pgPool,
  { keyword = "", categoryHint = "", userLat = null, userLng = null, limit = 8 } = {}
) {
  const { feeCfg, rawShops, itemsByShop, reviewsByShop, galleryByShop } = await loadCachedRawCatalog(pgPool);
  if (rawShops.length === 0) return { shops: [], feeCfg };

  const enriched = rawShops.map((s) => {
    const distanceKm = calcDistanceKm(userLat, userLng, s.lat, s.lng);
    const items = itemsByShop[s.shop_id] || [];
    const gallery = galleryByShop[s.shop_id] || [];
    const coverImage =
      s.cover_image_url || gallery[0] || items.find((i) => i.image_url)?.image_url || s.logo_url || "";

    const nextQueueNumber = Number(s.active_queue_count || 0) + 1;
    const prepMinutes = Math.max(
      feeCfg.sla_prep_minutes,
      nextQueueNumber * Math.max(6, Math.round(feeCfg.sla_prep_minutes * 0.7))
    );
    const travelMinutes = distanceKm !== null ? Math.max(3, Math.ceil(distanceKm * 2.5)) : null;
    const estimatedDeliveryMinutes =
      s.has_delivery && travelMinutes !== null
        ? prepMinutes + feeCfg.sla_pack_minutes + travelMinutes
        : prepMinutes + 10;

    let estimatedDeliveryFee = null;
    if (s.has_delivery) {
      if (distanceKm !== null) {
        const extraKm = Math.max(0, Math.ceil(distanceKm - 1));
        estimatedDeliveryFee = Math.round(feeCfg.base_fee + extraKm * feeCfg.per_km_fee);
      } else {
        estimatedDeliveryFee = Math.round(feeCfg.base_fee);
      }
    }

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
      lat: s.lat !== null && s.lat !== undefined ? Number(s.lat) : null,
      lng: s.lng !== null && s.lng !== undefined ? Number(s.lng) : null,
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
      next_queue_number: nextQueueNumber,
      estimated_wait_minutes: prepMinutes,
      estimated_travel_minutes: travelMinutes,
      estimated_delivery_minutes: estimatedDeliveryMinutes,
      estimated_delivery_fee: estimatedDeliveryFee,
      delivery_fee_base: feeCfg.base_fee,
      delivery_fee_per_km: feeCfg.per_km_fee,
      buyer_service_fee: feeCfg.buyer_service_fee,
      menu_items: items.slice(0, 15),
      menu_count: items.length,
    };
  });

  const kw = String(keyword || "").trim().toLowerCase();
  const cat = String(categoryHint || "").trim().toLowerCase();
  const cleanKw = `${kw} ${cat}`
    .replace(/(ค้นหา|หาร้าน|แนะนำ|อยากกิน|อยากซื้อ|ใกล้ฉัน|แถวนี้|เปลี่ยนไปเป็น|ไม่ต้อง|ดูร้าน|ร้าน|หน่อย|ค่ะ|ครับ|นำทาง|พาไป|ไปที่|ทิป|ค่าส่ง|หักเงิน|เปิด)/g, " ")
    .trim();
  const searchTerms = cleanKw.split(/\s+/).filter((w) => w.length >= 2);

  let matched = enriched;
  if (searchTerms.length > 0) {
    const scored = enriched
      .map((s) => {
        const hay = [
          s.shop_name,
          s.shop_type_name,
          s.story,
          s.description,
          ...s.menu_items.map((m) => `${m.item_name} ${m.quality_grade} ${m.description}`),
        ]
          .join(" ")
          .toLowerCase();
        // ใช้ทั้งการตรงคำและการเทียบคำพ้องเสียงภาษาไทย
        let score = thaiSimilarityScore(cleanKw, s.shop_name) * 2;
        for (const t of searchTerms) {
          score += thaiSimilarityScore(t, s.shop_name) * 2;
          if (s.shop_name.toLowerCase().includes(t)) score += 6;
          if (s.shop_type_name.toLowerCase().includes(t)) score += 4;
          if (hay.includes(t)) score += 2;
        }
        return { shop: s, score };
      })
      .filter((x) => x.score > 0);

    if (scored.length > 0) {
      scored.sort((a, b) => {
        if (b.score !== a.score) return b.score - a.score;
        return (a.shop.distance_km ?? 9999) - (b.shop.distance_km ?? 9999);
      });
      matched = scored.map((x) => x.shop);
    } else {
      matched.sort((a, b) => (a.distance_km ?? 9999) - (b.distance_km ?? 9999));
    }
  } else {
    matched.sort((a, b) => (a.distance_km ?? 9999) - (b.distance_km ?? 9999));
  }

  return { shops: matched.slice(0, limit), feeCfg };
}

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

  const deliveryFee = fulfillment === "DELIVERY" ? Number(payload.delivery_fee_amount || 0) : 0;
  const serviceFee = Number(payload.buyer_service_fee || 0);
  const tipAmount = fulfillment === "DELIVERY" ? Math.max(0, Number(payload.tip_amount || 0)) : 0;
  const grandTotal = Math.round((subtotal + deliveryFee + serviceFee + tipAmount) * 100) / 100;
  const queueNo = Number(payload.queue_no_assigned || 1);

  const ins = await pgPool.query(
    `INSERT INTO cyrus_voice_orders (
       order_ref, shop_id, shop_name, buyer_account_id, buyer_name,
       fulfillment_type, items_json, subtotal_amount, delivery_fee_amount,
       buyer_service_fee, tip_amount, grand_total_amount, delivery_feasibility_json,
       queue_no_assigned, party_size, scheduled_time_text, receiver_name,
       delivery_address, delivery_lat, delivery_lng, payment_method, note, status
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,'CONFIRMED')
     RETURNING *`,
    [
      orderRef, payload.shop_id, payload.shop_name || "", payload.buyer_account_id,
      payload.buyer_name || "", fulfillment, JSON.stringify(items), subtotal,
      deliveryFee, serviceFee, tipAmount, grandTotal,
      payload.delivery_feasibility ? JSON.stringify(payload.delivery_feasibility) : null,
      queueNo,
      payload.party_size ? parseInt(payload.party_size, 10) : null,
      payload.scheduled_time_text || null, payload.receiver_name || payload.buyer_name || null,
      payload.delivery_address || null, payload.delivery_lat ?? null, payload.delivery_lng ?? null,
      payload.payment_method || "PAY_AT_SHOP", payload.note || null,
    ]
  );

  // คืนระบบหักโต๊ะว่างอัตโนมัติเมื่อลูกค้าจองโต๊ะทานที่ร้าน (DINE_IN)
  if (fulfillment === "DINE_IN" && payload.shop_id) {
    try {
      await pgPool.query(
        `UPDATE shops SET available_tables = GREATEST(0, COALESCE(available_tables, 0) - 1)
         WHERE shop_id = $1 AND COALESCE(available_tables, 0) > 0`,
        [payload.shop_id]
      );
    } catch {}
  }

  // ล้างแคชเพื่อให้จำนวนคิวและโต๊ะว่างอัปเดตสดทันที
  rawCatalogCache.expiresAt = 0;

  return ins.rows[0];
}

module.exports = {
  ensureCommerceVoiceSchema,
  searchShopsWithDetails,
  countOnlineRidersNear,
  evaluateDeliveryFeasibility,
  buildDeductionSummary,
  createCyrusVoiceOrder,
};
