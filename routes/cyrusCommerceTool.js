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
  if (!opHours) return "เปิดให้บริการทุกวัน";
  if (typeof opHours === "string") return opHours;
  if (opHours.open && opHours.close) return `${opHours.open} ถึง ${opHours.close}`;
  if (opHours.open_time && opHours.close_time) return `${opHours.open_time} ถึง ${opHours.close_time}`;
  return "เปิดให้บริการทุกวัน";
}

// คำนวณความคล้ายของคำไทย (ช่วยแก้เคสไมค์ฟังเพี้ยน เช่น "สเต็กยายมา" -> "สเต็กยายมัท")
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

// โหลดข้อมูลร้านค้า เมนู รีวิว แกลเลอรี และค่าส่งพร้อมกันทั้งหมด + จำใน Cache 45 วินาที
async function loadCachedRawCatalog(pgPool) {
  const now = Date.now();
  if (rawCatalogCache.data && now < rawCatalogCache.expiresAt) {
    return rawCatalogCache.data;
  }

  await ensureCommerceVoiceSchema(pgPool);

  const [feeRes, radRes, shopsRes, itemsRes, reviewsRes, galleryRes] = await Promise.all([
    pgPool
      .query(
        `SELECT delivery_base_fee, delivery_per_km_fee, buyer_service_fee, sla_prep_minutes, sla_pack_minutes
         FROM sys_shop_fee_settings ORDER BY setting_id DESC LIMIT 1`
      )
      .catch(() => ({ rows: [] })),
    pgPool
      .query(`SELECT default_radius_km, food_radius_km, freight_radius_km FROM sys_shipper_settings LIMIT 1`)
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
      LIMIT 500
    `),
    pgPool
      .query(`SELECT shop_id, rating_overall::float AS rating, comment FROM shop_reviews ORDER BY created_at DESC LIMIT 80`)
      .catch(() => ({ rows: [] })),
    pgPool
      .query(`SELECT shop_id, image_url FROM shop_galleries ORDER BY sort_order ASC, created_at ASC LIMIT 200`)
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
    food_radius_km: Number(rad.food_radius_km || 10),
    default_radius_km: Number(rad.default_radius_km || 15),
    freight_radius_km: Number(rad.freight_radius_km || 30),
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
            ? `เหลือ ${it.stock_qty} ชิ้น`
            : "หมดชั่วคราว"
          : "พร้อมขาย",
      quality_grade: it.quality_grade || "คัดสรรชุมชน",
      quality_note: it.quality_note || it.description || "สดใหม่ ทำตามออเดอร์",
    });
  }

  const reviewsByShop = {};
  for (const rv of reviewsRes.rows || []) {
    if (!reviewsByShop[rv.shop_id]) reviewsByShop[rv.shop_id] = [];
    if (reviewsByShop[rv.shop_id].length < 2) reviewsByShop[rv.shop_id].push(rv);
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

async function countOnlineRidersNear(pgPool, shopLat, shopLng, maxRadiusKm = 15) {
  try {
    const now = Date.now();
    let allOnline = ridersCache.rows;
    if (now >= ridersCache.expiresAt) {
      const res = await pgPool.query(`
        SELECT shipper_id,
               COALESCE(live_lat, current_lat) AS lat,
               COALESCE(live_lng, current_lng) AS lng
        FROM shipper_profiles
        WHERE COALESCE(is_online, FALSE) = TRUE
          AND COALESCE(UPPER(approval_status), 'APPROVED') = 'APPROVED'
      `);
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

function classifyItemsSensitivity(items = [], shopTypeName = "", shopName = "") {
  const combined = [...items.map((i) => `${i.item_name || ""}`), shopTypeName, shopName].join(" ").toLowerCase();
  if (/(กาแฟ|คาเฟ่|ชาเย็น|ชาเขียว|ชาไทย|ชานม|ไข่มุก|โกโก้|น้ำปั่น|สมูทตี้|ไอศกรีม|บิงซู|coffee|cafe)/i.test(combined)) {
    return {
      group: "COLD_MELTING",
      label: "เครื่องดื่มเย็นหรือของละลายง่าย",
      safe_km: 3.5,
      max_km: 8,
      advice: "แนะนำให้แจ้งร้านแยกน้ำแข็งเพื่อไม่ให้รสชาติจืดลงค่ะ",
    };
  }
  if (/(ก๋วยเตี๋ยว|บะหมี่|ต้มยำ|สเต็ก|ของทอด|ไก่ทอด|หมูกระทะ|ชาบู)/i.test(combined)) {
    return {
      group: "HOT_SOUP_CRISPY",
      label: "อาหารร้อนหรือของทอด",
      safe_km: 5,
      max_km: 12,
      advice: "แนะนำให้แจ้งร้านแยกน้ำซุปหรือแยกซอสค่ะ",
    };
  }
  return {
    group: "FRESH_FOOD",
    label: "อาหารและสินค้าทั่วไป",
    safe_km: 8,
    max_km: 20,
    advice: "จัดส่งได้สะดวกตามปกติค่ะ",
  };
}

function evaluateDeliveryFeasibility({ shop, items = [], feeCfg, ridersInfo = { nearby_online: 0 } }) {
  if (!shop) return { level: "UNKNOWN", can_deliver: false, headline: "ยังไม่ได้เลือกร้าน", reasons: [], suggestion: "" };
  const sensitivity = classifyItemsSensitivity(items, shop.shop_type_name, shop.shop_name);
  const distKm = shop.distance_km !== null && shop.distance_km !== undefined ? Number(shop.distance_km) : null;
  const estMins = Number(shop.estimated_delivery_minutes || 20);
  const effectiveMaxKm = Math.min(sensitivity.max_km, Number(feeCfg?.food_radius_km || 10));

  if (!shop.has_delivery) {
    return {
      level: "NOT_RECOMMENDED",
      can_deliver: false,
      headline: "ร้านนี้ยังไม่มีบริการจัดส่ง",
      reasons: ["รองรับเฉพาะมารับเองหรือทานที่ร้าน"],
      suggestion: "แนะนำสั่งมารับเองหรือให้นำทางไปที่ร้านแทนค่ะ",
    };
  }

  const reasons = [];
  let level = "FEASIBLE";
  if (distKm !== null && distKm > effectiveMaxKm) {
    level = "NOT_RECOMMENDED";
    reasons.push(`ระยะทาง ${distKm} กิโลเมตร ไกลเกินระยะที่เหมาะสมสำหรับ${sensitivity.label}`);
  } else if (distKm !== null && distKm > sensitivity.safe_km) {
    level = "RISKY_WITH_ADVICE";
    reasons.push(`ระยะทาง ${distKm} กิโลเมตร ใช้เวลาส่งประมาณ ${estMins} นาที`);
  } else if (distKm !== null) {
    reasons.push(`ระยะทาง ${distKm} กิโลเมตร ใกล้และเหมาะสมมาก`);
  }

  if (ridersInfo.nearby_online === 0) {
    if (level === "FEASIBLE") level = "RISKY_WITH_ADVICE";
    reasons.push("ขณะนี้ยังไม่พบไรเดอร์ออนไลน์ใกล้เคียง อาจต้องรอนานกว่าปกติ");
  } else {
    reasons.push(`มีไรเดอร์ออนไลน์ในพื้นที่ ${ridersInfo.nearby_online} คน`);
  }

  return {
    level,
    can_deliver: true,
    sensitivity_group: sensitivity.group,
    distance_km: distKm,
    estimated_minutes: estMins,
    nearby_riders: ridersInfo.nearby_online,
    headline:
      level === "NOT_RECOMMENDED"
        ? "ไม่แนะนำให้จัดส่งระยะนี้"
        : level === "RISKY_WITH_ADVICE"
        ? "จัดส่งได้แต่มีข้อควรระวัง"
        : "จัดส่งได้สะดวก",
    reasons,
    suggestion: sensitivity.advice,
  };
}

function buildDeductionSummary({ items = [], shop = null, fulfillmentType = "DELIVERY", tipAmount = 0, feeCfg = { base_fee: 20, per_km_fee: 8, buyer_service_fee: 0 } }) {
  const subtotal = items.reduce((s, it) => s + Number(it.price || 0) * Math.max(1, Number(it.quantity || 1)), 0);
  const cleanFulfill = String(fulfillmentType || "PICKUP").toUpperCase();
  const isDelivery = cleanFulfill === "DELIVERY";
  const deliveryFee = isDelivery ? Number(shop?.estimated_delivery_fee ?? feeCfg.base_fee ?? 0) : 0;
  const serviceFee = Number(feeCfg?.buyer_service_fee ?? 0);
  const tip = isDelivery ? Math.max(0, Number(tipAmount || 0)) : 0;
  const grandTotal = Math.round((subtotal + deliveryFee + serviceFee + tip) * 100) / 100;

  const lines = [
    { key: "SUBTOTAL", label: "ค่าสินค้า", amount: subtotal, why: "พักเงินในระบบกลาง Banrao Escrow จนกว่าจะได้รับสินค้าครบ" },
  ];
  if (isDelivery) {
    lines.push({ key: "DELIVERY_FEE", label: "ค่าจัดส่ง", amount: deliveryFee, why: "คำนวณตามระยะทางจริงเพื่อเป็นค่าแรงพี่ไรเดอร์" });
  }
  if (serviceFee > 0) {
    lines.push({ key: "SERVICE_FEE", label: "ค่าบริการระบบ", amount: serviceFee, why: "ดูแลระบบและคุ้มครองคำสั่งซื้อ" });
  }
  if (isDelivery) {
    lines.push({ key: "TIP", label: "ทิปไรเดอร์", amount: tip, why: "ไม่บังคับ ส่งตรงถึงคนขับเต็มร้อยเปอร์เซ็นต์" });
  }
  return { fulfillment_type: cleanFulfill, subtotal_amount: subtotal, delivery_fee_amount: deliveryFee, buyer_service_fee: serviceFee, tip_amount: tip, grand_total_amount: grandTotal, lines };
}

async function searchShopsWithDetails(pgPool, { keyword = "", categoryHint = "", userLat = null, userLng = null, limit = 6 } = {}) {
  const { feeCfg, rawShops, itemsByShop, reviewsByShop, galleryByShop } = await loadCachedRawCatalog(pgPool);
  if (rawShops.length === 0) return { shops: [], feeCfg };

  const enriched = rawShops.map((s) => {
    const distanceKm = calcDistanceKm(userLat, userLng, s.lat, s.lng);
    const items = itemsByShop[s.shop_id] || [];
    const gallery = galleryByShop[s.shop_id] || [];
    const coverImage = s.cover_image_url || gallery[0] || items.find((i) => i.image_url)?.image_url || s.logo_url || "";
    const nextQueueNumber = Number(s.active_queue_count || 0) + 1;
    const prepMinutes = Math.max(feeCfg.sla_prep_minutes, nextQueueNumber * 6);
    const travelMinutes = distanceKm !== null ? Math.max(3, Math.ceil(distanceKm * 2.5)) : null;
    const estimatedDeliveryMinutes = s.has_delivery && travelMinutes !== null ? prepMinutes + feeCfg.sla_pack_minutes + travelMinutes : prepMinutes + 10;

    let estimatedDeliveryFee = null;
    if (s.has_delivery) {
      estimatedDeliveryFee =
        distanceKm !== null
          ? Math.round(feeCfg.base_fee + Math.max(0, Math.ceil(distanceKm - 1)) * feeCfg.per_km_fee)
          : Math.round(feeCfg.base_fee);
    }

    return {
      shop_id: s.shop_id,
      shop_name: s.shop_name,
      shop_type_name: s.shop_type_name,
      story: s.story_text || s.description || "ร้านค้าคุณภาพประจำชุมชนบ้านเรา",
      cover_image_url: coverImage,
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
      estimated_delivery_minutes: estimatedDeliveryMinutes,
      estimated_delivery_fee: estimatedDeliveryFee,
      delivery_fee_base: feeCfg.base_fee,
      buyer_service_fee: feeCfg.buyer_service_fee,
      menu_items: items.slice(0, 10),
      menu_count: items.length,
    };
  });

  const cleanKw = `${keyword || ""} ${categoryHint || ""}`
    .toLowerCase()
    .replace(/(ค้นหา|หาร้าน|แนะนำ|อยากกิน|อยากซื้อ|ใกล้ฉัน|แถวนี้|เปลี่ยนไปเป็น|ไม่ต้อง|ดูร้าน|ร้าน|หน่อย|ค่ะ|ครับ|นำทาง|พาไป|ไปที่|เปิด)/g, " ")
    .trim();

  const searchTerms = cleanKw.split(/\s+/).filter((w) => w.length >= 2);

  let matched = enriched;
  if (searchTerms.length > 0) {
    const scored = enriched
      .map((s) => {
        const hay = [s.shop_name, s.shop_type_name, ...s.menu_items.map((m) => m.item_name)].join(" ").toLowerCase();
        let score = thaiSimilarityScore(cleanKw, s.shop_name) * 2;
        for (const t of searchTerms) {
          score += thaiSimilarityScore(t, s.shop_name) * 2;
          if (s.shop_type_name.toLowerCase().includes(t)) score += 4;
          if (hay.includes(t)) score += 3;
        }
        return { shop: s, score };
      })
      .filter((x) => x.score > 0);

    if (scored.length > 0) {
      scored.sort((a, b) => b.score - a.score || (a.shop.distance_km ?? 9999) - (b.shop.distance_km ?? 9999));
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
  const subtotal = items.reduce((s, it) => s + Number(it.price || 0) * Math.max(1, Number(it.quantity || 1)), 0);
  const fulfillment = ["PICKUP", "DELIVERY", "DINE_IN"].includes(String(payload.fulfillment_type || "").toUpperCase())
    ? String(payload.fulfillment_type).toUpperCase()
    : "PICKUP";
  const deliveryFee = fulfillment === "DELIVERY" ? Number(payload.delivery_fee_amount || 0) : 0;
  const serviceFee = Number(payload.buyer_service_fee || 0);
  const tipAmount = fulfillment === "DELIVERY" ? Math.max(0, Number(payload.tip_amount || 0)) : 0;
  const grandTotal = Math.round((subtotal + deliveryFee + serviceFee + tipAmount) * 100) / 100;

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
      Number(payload.queue_no_assigned || 1),
      payload.party_size ? parseInt(payload.party_size, 10) : null,
      payload.scheduled_time_text || null, payload.receiver_name || payload.buyer_name || null,
      payload.delivery_address || null, payload.delivery_lat ?? null, payload.delivery_lng ?? null,
      payload.payment_method || "PAY_AT_SHOP", payload.note || null,
    ]
  );
  rawCatalogCache.expiresAt = 0; // ล้าง cache เมื่อมีออเดอร์ใหม่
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
