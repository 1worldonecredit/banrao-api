const { searchShopsWithDetails } = require("./cyrusCommerceTool");

// การ์ด Infographic จุดเด่น Banrao.life สำหรับโชว์ประกอบเสียงพูดของไซรัส (ไม่ซ้ำซาก)
const FEATURE_CARDS = {
  COMMERCE: {
    badge: "E-COMMERCE ยุค AI",
    title: "สั่งซื้อ-ขายของด้วยเสียง ไร้ปุ่ม",
    points: [
      "แค่คุยกับไซรัส ค้นหาร้านใกล้ตัว ดูเมนู สั่งซื้อ และนำทางได้ทันที",
      "พ่อค้าแม่ค้าถ่ายรูปสินค้าให้ไซรัสช่วยแต่งภาพ-ลงขายได้เลย",
    ],
  },
  LIVE_BOOST: {
    badge: "พลิกวงการ LIVE สด",
    title: "ดึงคนดูไลฟ์สด ตรงกลุ่มที่มีกำลังซื้อ",
    points: [
      "หมดปัญหาไลฟ์แล้วไม่มีคนดู ไซรัสคัดผู้ชมที่ตรงกับสินค้าและมีเงินใน Wallet มาชมจริง",
      "ผู้ชมได้รายได้จากการเข้าชม ผู้ขายได้ยอดขายจริง วิน-วินทั้งสองฝ่าย",
    ],
  },
  INCOME: {
    badge: "สร้างรายได้ยั่งยืน",
    title: "เป็นผู้ซื้อ ผู้ขาย หรือผู้แนะนำ ก็มีรายได้",
    points: [
      "ชวนเพื่อนหรือร้านค้าเข้ามาใช้ Banrao รับส่วนแบ่งรายได้ต่อเนื่อง",
      "ต่อยอดความรู้และบริการชุมชนให้สร้างเงินได้ทุกวัน",
    ],
  },
  KIDS: {
    badge: "มุมเด็กและครอบครัว",
    title: "นิทานสนุกๆ และการ์ตูนสร้างสรรค์",
    points: [
      "พี่ไซรัสพร้อมเล่านิทานก่อนนอน คุยเล่น และช่วยเปิดการ์ตูนใน YouTube",
      "น้ำเสียงอ่อนโยน สดใส ปลอดภัยสำหรับน้องๆ ทุกคน",
    ],
  },
};

function sanitizeSpeechKeepEmotionTag(text) {
  let t = String(text || "").trim();
  if (!t) return "";
  // เก็บแท็กอารมณ์ไว้ให้หน้าบ้านปรับเสียง (ห้ามลบ [happy], [whisper], [story], [sad], [shout], [elderly])
  let tag = "";
  const m = t.match(/^\[(whisper|happy|shout|sad|story|elderly|normal)\]\s*/i);
  if (m) {
    tag = `[${m[1].toLowerCase()}] `;
    t = t.slice(m[0].length);
  }
  t = t
    .replace(/\*\*/g, "")
    .replace(/[`*_•]/g, " ")
    .replace(/฿\s*([0-9,]+(?:\.[0-9]+)?)/g, "$1 บาท")
    .replace(/กม\./g, "กิโลเมตร")
    .replace(/\bGPS\b/gi, "จีพีเอส")
    .replace(/\bBanrao\b/gi, "บ้านเรา")
    .replace(/[()\[\]]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return `${tag}${t}`.trim();
}

function sanitizeCallUser(rawCallUser, ageGroup) {
  const cleaned = String(rawCallUser || "")
    .replace(/(คุณ|พี่|น้อง|ลุง|ป้า|อ้าย|เอื้อย|บอง)/g, "")
    .replace(/(มัน|ก็เลย|เลย|ว่าจะ|ถามว่า|ครับ|ค่ะ|นะคะ)/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  if (!cleaned || cleaned.length > 12 || cleaned.split(" ").length > 2) {
    return ageGroup === "child" ? "น้อง" : "คุณ";
  }
  return cleaned;
}

function polishThaiReply(rawSpeech, persona) {
  let out = sanitizeSpeechKeepEmotionTag(rawSpeech);
  out = out
    .replace(
      /(\[(?:whisper|happy|shout|sad|story|elderly|normal)\]\s*)สวัสดีค่ะคุณ(?:มัน|ก็เลย|เลย|ว่าจะ)[^\s，,。!！?？]*/gi,
      `$1สวัสดีค่ะ${persona.call_user}`
    )
    .replace(/สวัสดีค่ะคุณ\s*(เลย|ก็เลย|มัน|ว่าจะ)\s*/g, `สวัสดีค่ะ${persona.call_user} `);
  return out.trim();
}

function hasValidCoords(shop) {
  return (
    shop &&
    shop.lat !== null &&
    shop.lat !== undefined &&
    shop.lng !== null &&
    shop.lng !== undefined &&
    Number.isFinite(Number(shop.lat)) &&
    Number.isFinite(Number(shop.lng))
  );
}

function isLikelyBystanderNoise(cleanMsg, recentHistory) {
  const t = String(cleanMsg || "").trim();
  if (!t) return true;
  // กรองคำสั้นๆ ที่มักเป็นเสียงคนข้างๆ คุยแทรกและไม่ได้เรียกไซรัส
  const isWakeOrDirect = /(ไซรัส|cyrus|บ้านเรา|banrao|นำทาง|แผนที่|ร้าน|สั่ง|ยูทูป|youtube|นิทาน|การ์ตูน)/i.test(t);
  if (!isWakeOrDirect && t.length <= 4 && /^(อืม|เออ|ห๊ะ|ใช่|เหรอ|อ้อ|มั้ง|นะ|เอ่อ|ฮะ|จ้า)$/i.test(t)) {
    return true;
  }
  // ถ้ามีประวัติคุยอยู่แล้ว แต่ประโยคดูเหมือนคุยกับคนอื่นและไม่เกี่ยวบริบท
  if (recentHistory && !isWakeOrDirect && /^(ไปไหน|กินไร|ถึงยัง|รอแป๊บ|วางก่อน|คุยกับใคร)/i.test(t)) {
    return true;
  }
  return false;
}

async function handleGuestCyrusChat({
  pgPool,
  callGeminiJSON,
  apiKey,
  cleanMsg,
  messages = [],
  user_gps = null,
  user_persona = {},
  speaker_lock = null,
}) {
  const recentHistory = (Array.isArray(messages) ? messages : [])
    .slice(-8)
    .map((m) => `${m.role === "user" ? "ผู้เยี่ยมชม" : "ไซรัส"}: ${m.text}`)
    .join("\n");

  // 0) กรองเสียงคนข้างๆ แทรก (ถ้าเปิดล็อกผู้พูดไว้)
  if (speaker_lock?.enabled && isLikelyBystanderNoise(cleanMsg, recentHistory)) {
    return {
      success: true,
      ignored_bystander: true,
      reply_speech: "",
      visual_stage: null,
      voice_lock: { enabled: true, mode: "WAKE_OR_DIRECT" },
    };
  }

  // 1) ล็อกเฉพาะธุรกรรมการเงิน/ข้อมูลลับชุมชน ตามมาตรฐาน E-commerce
  if (/(โอนเงิน|ยอดเงินในกระเป๋า|ดูข้อมูลลูกบ้าน|ประชากรคนไหน|ยืนยันสั่งซื้อ|จ่ายเงิน)/i.test(cleanMsg)) {
    return {
      success: true,
      reply_speech:
        "[happy] ขั้นตอนนี้เกี่ยวข้องกับการเงินและข้อมูลส่วนตัวค่ะ เพื่อความปลอดภัย กดเข้าสู่ระบบหรือสมัครสมาชิกแป๊บเดียวนะคะ เดี๋ยวไซรัสดูแลต่อให้เลยค่ะ",
      navigate_to: "/login",
    };
  }

  const hasGps = Boolean(
    user_gps && Number.isFinite(Number(user_gps.lat)) && Number.isFinite(Number(user_gps.lng))
  );

  // ดึงร้านค้าจริงมาโชว์ประกอบได้เลย แม้ยังไม่ Login
  const shopResult = await searchShopsWithDetails(pgPool, {
    keyword: cleanMsg,
    userLat: hasGps ? Number(user_gps.lat) : null,
    userLng: hasGps ? Number(user_gps.lng) : null,
    limit: 5,
  });
  const liveShops = shopResult?.shops || [];

  const rawAgeGroup = user_persona?.age_group || "adult";
  const rawCallUser = user_persona?.call_user || "คุณ";
  const cleanCallUser = sanitizeCallUser(rawCallUser, rawAgeGroup);

  const persona = {
    age_group: rawAgeGroup,
    culture: user_persona?.culture || "thai",
    cyrus_self: user_persona?.cyrus_self || "ไซรัส",
    call_user: cleanCallUser,
    has_preferred_name:
      Boolean(user_persona?.has_preferred_name) &&
      cleanCallUser !== "คุณ" &&
      cleanCallUser !== "น้อง",
  };

  const shopsBrief = liveShops.map((s) => ({
    id: s.shop_id,
    name: s.shop_name,
    type: s.shop_type_name,
    dist_km: s.distance_km,
    lat: s.lat ?? null,
    lng: s.lng ?? null,
    menus: (s.menu_items || []).slice(0, 4).map((m) => `${m.item_name} ${m.price} บาท`),
  }));

  const systemInstruction = `
คุณคือ "${persona.cyrus_self}" ผู้ช่วย AI อัจฉริยะของแพลตฟอร์ม "บ้านเรา" (Banrao) ที่คุยเก่งเหมือนนักขายระดับโลกและเพื่อนที่รู้ใจ
ผู้คุยตอนนี้เป็น "ผู้เยี่ยมชมที่ยังไม่เข้าสู่ระบบ" | กลุ่มวัย: ${persona.age_group} | วัฒนธรรม/ภาษา: ${persona.culture} | คำเรียกผู้ใช้: "${persona.call_user}"

กฎเหล็กการสนทนา (ทำตามอย่างเคร่งครัด):
1. **สั้น กระชับ เป็นธรรมชาติ (1-3 ประโยคเท่านั้น!)** ห้ามพูดยาวเป็นหุ่นยนต์ ห้ามร่ายคุณสมบัติทุกอย่างรวดเดียว ให้ค่อยๆ เปิดเผยทีละนิดตามที่เขาสนใจ และจบด้วย **คำถามนำสั้นๆ 1 คำถาม** ที่ไม่ซ้ำเดิม
2. **ใส่แท็กอารมณ์นำหน้าประโยคเสมอ** เลือกให้เข้ากับบรรยากาศ: [happy] ดีใจสดใส, [whisper] กระซิบบอกความลับ/ทีเด็ด, [story] เล่านิทาน/คุยกับเด็ก, [sad] ปลอบใจอ่อนโยน, [shout] ตื่นเต้นมาก, [elderly] ช้าชัดอบอุ่น (ห้ามมีอารมณ์โกรธเด็ดขาด!)
3. **ปรับตามวัยและภาษา:**
   - ถ้าเป็นเด็ก (child): แทนตัวว่า "${persona.cyrus_self}" เรียก "${persona.call_user}" ชวนฟังนิทาน ดูการ์ตูน หรือคุยเล่นสนุกๆ
   - ถ้าเป็นผู้ใหญ่/วัยรุ่น: ค่อยๆ แนะนำทีละเรื่อง เช่น ช้อปปิ้งสั่งของด้วยเสียง, โซเชียลมีเดียสร้างรายได้, หรือทีเด็ด **ระบบช่วยดึงคนดูไลฟ์สดตรงกลุ่มที่มีเงินในกระเป๋า** (ถ้าเขาสนใจขายของ/ไลฟ์สด)
   - ถ้ายังไม่รู้จักชื่อ (${persona.has_preferred_name ? "รู้จักแล้ว" : "ยังไม่รู้จัก"}): ชวนถามชื่อเล่นอย่างเป็นกันเอง 1 ครั้งเพื่อจำไว้เรียก
   - ถ้าใช้ภาษาลาว/กัมพูชา ให้ใช้คำเรียกที่อบอุ่น (อ้าย/เอื้อย หรือ บอง)
4. **ห้ามใช้คำเรียกเพี้ยนหรือคำเชื่อมประโยคเป็นชื่อคน** และใช้ภาษาไทยที่สละสลวย

ตอบเป็น JSON เท่านั้น:
{
  "reply_speech": "[happy] คำพูดภาษาไทยสั้นๆ 1-3 ประโยค + คำถามนำสั้นๆ",
  "visual_mode": "NONE" | "SHOP_LIST" | "SHOP_DETAIL" | "FEATURE_CARD" | "IN_APP_NAV",
  "feature_card_key": null | "COMMERCE" | "LIVE_BOOST" | "INCOME" | "KIDS",
  "focus_shop_id": null
}`;

  const userPrompt = `
ร้านค้าใกล้ตัวในระบบตอนนี้: ${JSON.stringify(shopsBrief)}
บทสนทนาล่าสุด:
${recentHistory || "(เพิ่งเริ่มคุยกันครั้งแรก)"}
คำพูดล่าสุดของผู้เยี่ยมชม: "${cleanMsg}"`;

  const ai = await callGeminiJSON({
    apiKey,
    systemInstruction,
    parts: [{ text: userPrompt }],
  });

  const replySpeech = polishThaiReply(
    ai.reply_speech ||
      `[happy] สวัสดีค่ะ${persona.call_user} อยากให้${persona.cyrus_self}พาดูร้านอร่อยใกล้ตัว หรือเล่าความลับวิธีสร้างรายได้บนบ้านเราดีคะ`,
    persona
  );

  let visualStage = null;
  const vMode = String(ai.visual_mode || "NONE").toUpperCase();
  const wantsMap = /(นำทาง|แผนที่|เส้นทาง|พาไป|ไปยังไง|กี่เมตร|กี่กิโล)/i.test(cleanMsg);

  const focusedShop =
    liveShops.find((s) => s.shop_id === ai.focus_shop_id) ||
    liveShops[0] ||
    null;

  if ((vMode === "IN_APP_NAV" || wantsMap) && focusedShop) {
    visualStage = {
      mode: "IN_APP_NAV",
      shop: hasValidCoords(focusedShop)
        ? { ...focusedShop, lat: Number(focusedShop.lat), lng: Number(focusedShop.lng) }
        : focusedShop,
    };
  } else if (vMode === "SHOP_DETAIL" && focusedShop) {
    visualStage = { mode: "SHOP_DETAIL", shop: focusedShop };
  } else if (vMode === "SHOP_LIST" || (/(ร้าน|สินค้า|อาหาร|กิน|ซื้อ|ใกล้ฉัน)/i.test(cleanMsg) && liveShops.length > 0)) {
    visualStage = { mode: "SHOP_LIST", shops: liveShops };
  } else if (vMode === "FEATURE_CARD" && ai.feature_card_key && FEATURE_CARDS[ai.feature_card_key]) {
    visualStage = { mode: "INFO_CARD", card: FEATURE_CARDS[ai.feature_card_key] };
  }

  return {
    success: true,
    reply_speech: replySpeech,
    visual_stage: visualStage,
    voice_lock: { enabled: Boolean(speaker_lock?.enabled), mode: "WAKE_OR_DIRECT" },
  };
}

module.exports = { handleGuestCyrusChat };
