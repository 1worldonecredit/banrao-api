const { searchShopsWithDetails } = require("./cyrusCommerceTool");

// คลังปริศนาคำทาย "อะไรเอ่ย" สำหรับเด็กอายุไม่เกิน 8 ปี แยกตามหมวด
const KIDS_RIDDLES = [
  // หมวดสัตว์ (อนุบาล - ประถมต้น)
  { id: "a1", category: "สัตว์", minAge: 3, q: "อะไรเอ่ย เดินช้าแต่พกบ้านไปด้วย?", a: "หอยทาก", imgQuery: "cute snail cartoon illustration for kids" },
  { id: "a2", category: "สัตว์", minAge: 3, q: "อะไรเอ่ย มีปีกแต่บินไม่ได้ ร้องก๊าบ ๆ อยู่ในน้ำ?", a: "เป็ด", imgQuery: "cute duck swimming cartoon for kids" },
  { id: "a3", category: "สัตว์", minAge: 4, q: "อะไรเอ่ย มีเขาแต่ไม่ใช่วัว ชอบกระโดดอยู่ในป่า?", a: "กวาง", imgQuery: "cute deer forest cartoon for kids" },
  { id: "a4", category: "สัตว์", minAge: 3, q: "อะไรเอ่ย ตัวกลมสี่ขา จมูกยาวเป็นวา ชอบกินกล้วย อ้อย?", a: "ช้าง", imgQuery: "cute baby elephant cartoon for kids" },
  { id: "a5", category: "สัตว์", minAge: 5, q: "อะไรเอ่ย ชื่อแรกน่ากลัว ชื่อหลังสวยหรู?", a: "ผีเสื้อ", imgQuery: "colorful butterfly cartoon for kids" },
  // หมวดสิ่งของรอบตัว
  { id: "o1", category: "สิ่งของรอบตัว", minAge: 4, q: "อะไรเอ่ย มีฟันเยอะ แต่ไม่เคยกินข้าว?", a: "หวี", imgQuery: "colorful hair comb cartoon for kids" },
  { id: "o2", category: "สิ่งของรอบตัว", minAge: 4, q: "อะไรเอ่ย ใส่ของได้ แต่มีรูเต็มไปหมด?", a: "ตะกร้า", imgQuery: "woven basket cartoon for kids" },
  { id: "o3", category: "สิ่งของรอบตัว", minAge: 5, q: "อะไรเอ่ย หุบเท่าแขน แบนเท่าถาด กันแดดกันฝนได้?", a: "ร่ม", imgQuery: "colorful umbrella rain cartoon for kids" },
  { id: "o4", category: "สิ่งของรอบตัว", minAge: 4, q: "อะไรเอ่ย บีบก้นออกปาก?", a: "ยาสีฟัน", imgQuery: "toothpaste tube cartoon for kids" },
  { id: "o5", category: "สิ่งของรอบตัว", minAge: 4, q: "อะไรเอ่ย กลางวันแบน กลางคืนพอง?", a: "หมอน", imgQuery: "soft pillow cartoon for kids" },
  // หมวดร่างกาย (ฝึกสังเกต)
  { id: "b1", category: "ร่างกาย", minAge: 5, q: "อะไรเอ่ย เวลาเรานอนมันยืน เวลาเรายืนมันนอน?", a: "เท้า", imgQuery: "happy feet cartoon illustration kids" },
  { id: "b2", category: "ร่างกาย", minAge: 5, q: "อะไรเอ่ย เกิดมาเป็นคู่อยู่ใกล้ ๆ แต่ไม่เคยเห็นกัน?", a: "หู", imgQuery: "cute cartoon ears listening kids" },
  { id: "b3", category: "ร่างกาย", minAge: 6, q: "อะไรเอ่ย ตัดโคนไม่ตาย ตัดปลายไม่เน่า?", a: "ผม", imgQuery: "kids hair cartoon illustration" },
  { id: "b4", category: "ร่างกาย", minAge: 5, q: "อะไรเอ่ย ใกล้ก็ไม่ใกล้ ไกลก็ไม่ไกล มองเห็นอยู่ไร ๆ?", a: "จมูก", imgQuery: "cute cartoon nose kids" },
  // หมวดกวน ๆ ฮา ๆ (สำหรับเด็ก 6-8 ปี)
  { id: "f1", category: "กวนๆ ฮาๆ", minAge: 6, q: "รถอะไรเอ่ย เดินไม่ได้?", a: "รถเข็น", imgQuery: "wheelbarrow cart cartoon kids" },
  { id: "f2", category: "กวนๆ ฮาๆ", minAge: 6, q: "ตู้เย็นอะไรเอ่ย ไม่เย็น?", a: "ตู้เย็นที่ปลั๊กหลุด", imgQuery: "fridge cartoon unplugged funny kids" },
  { id: "f3", category: "กวนๆ ฮาๆ", minAge: 6, q: "หนังอะไรเอ่ย ดูแล้วไม่รู้เรื่อง?", a: "หนังสือ", imgQuery: "cute storybook cartoon kids" },
  { id: "f4", category: "กวนๆ ฮาๆ", minAge: 6, q: "ฝันอะไรเอ่ย เป็นจริงตลอด?", a: "ฝันว่าฉี่", imgQuery: "funny sleepy kid dream cartoon" },
  { id: "f5", category: "กวนๆ ฮาๆ", minAge: 7, q: "อะไรเอ่ย ไม่ได้ตั้งใจฟัง แต่ได้ยินทุกครั้ง?", a: "นินทา", imgQuery: "kids whispering cartoon funny" },
];

// คำศัพท์ภาษาอังกฤษ A-Z และคำศัพท์ง่าย-ยากตามวัย
const KIDS_EN_LEVELS = {
  starter: [
    { letter: "A", word: "Apple", phonics: "แอพ-เพิล", meaning: "แอปเปิ้ล" },
    { letter: "B", word: "Bird", phonics: "เบิร์ด", meaning: "นก" },
    { letter: "C", word: "Cat", phonics: "แคท", meaning: "แมว" },
    { letter: "D", word: "Duck", phonics: "ดัค", meaning: "เป็ด" },
    { letter: "E", word: "Elephant", phonics: "เอ-เล-เฟินทฺ", meaning: "ช้าง" },
  ],
  junior: [
    { letter: "B", word: "Butterfly", phonics: "บัท-เทอร์-ฟลาย", meaning: "ผีเสื้อ" },
    { letter: "S", word: "Snail", phonics: "สเนล", meaning: "หอยทาก" },
    { letter: "U", word: "Umbrella", phonics: "อัม-เบรล-ลา", meaning: "ร่ม" },
    { letter: "P", word: "Pillow", phonics: "พิล-โลว", meaning: "หมอน" },
    { letter: "F", word: "Friend", phonics: "เฟรนด์", meaning: "เพื่อน" },
  ],
};

// การ์ด Infographic ระบบบ้านเรา (เน้นแนะนำแพลตฟอร์มบริหารชุมชน 360° เป็นหลัก)
const FEATURE_CARDS = {
  COMMUNITY_360: {
    badge: "BANRAO 360°",
    title: "ระบบบริหารชุมชนและงบประมาณโปร่งใส",
    points: [
      "ผู้ใหญ่บ้าน คณะกรรมการ และชาวบ้านดูข้อมูลร่วมกันบน Cloud แบบเรียลไทม์",
      "รองรับผู้บังคับบัญชาตั้งแต่หมู่บ้าน ตำบล อำเภอ จังหวัด จนถึงระดับประเทศ",
      "มีระบบส่งต่องานอัตโนมัติเมื่อหมดวาระ โยกย้าย หรือปลด ข้อมูลไม่สูญหาย",
    ],
  },
  WATER_FUND: {
    badge: "ประปา & กองทุน",
    title: "ค่าน้ำออนไลน์ และอนุมัติเบิกจ่าย 2 ใน 3 / 3 ใน 5",
    points: [
      "แยกบทบาทประธาน เหรัญญิก และคนเก็บค่าน้ำ พร้อมใบแจ้งหนี้-ใบเสร็จเรียลไทม์",
      "ชำระได้ทั้งเงินสดและ Wallet พร้อมลายเซ็นอนุมัติ 2 ใน 3 หรือ 3 ใน 5 คน",
      "บริหารเงินกองทุนหมู่บ้านอย่างตรวจสอบได้ทุกโครงการ",
    ],
  },
  FUNERAL_MAP: {
    badge: "ฌาปนกิจ & แผนที่ดาวเทียม",
    title: "กองทุนฌาปนกิจโปร่งใส และผังบ้านเลขที่",
    points: [
      "สมาชิกเห็นรายชื่อ เงินสะสม สิทธิ์ของตน และยอดเบิกจ่ายแต่ละรายชัดเจน",
      "ปักพิกัดบ้านเลขที่ สิ่งปลูกสร้าง วัด โรงเรียน ที่พัก และดูประชากรแฝงเรียลไทม์",
    ],
  },
  GOVERNANCE_HANDOVER: {
    badge: "ครบทุกภาคส่วนในชุมชน",
    title: "วัด โรงเรียน อสม. ที่พัก และเศรษฐกิจท้องถิ่น",
    points: [
      "คณะกรรมการวัดเก็บข้อมูลพระ/กิจสงฆ์ โรงเรียน อสม. ติดตามสุขภาพ และจองที่พัก",
      "ร้านค้าและผู้มีรถส่งอาหารสร้างรายได้ในหมู่บ้านและข้ามหมู่บ้าน โดยมีไซรัสช่วยแนะนำ",
    ],
  },
  COMMERCE: {
    badge: "เศรษฐกิจชุมชน",
    title: "ร้านค้าและไรเดอร์ท้องถิ่น (ต้องเข้าสู่ระบบเพื่อสั่งซื้อ)",
    points: [
      "ร้านค้าในชุมชนลงทะเบียนและเปิดรับออเดอร์ร่วมกับผู้ส่งอาหารในพื้นที่",
      "โหมดผู้เยี่ยมชมดูข้อมูลและเส้นทางได้ แต่ต้องเข้าสู่ระบบก่อนยืนยันสั่งซื้อ",
    ],
  },
  KIDS: {
    badge: "มุมเด็กและครอบครัว",
    title: "พี่ไซรัสชวนเล่น เรียนภาษาอังกฤษ A-Z และทายปริศนา",
    points: [
      "ฝึกออกเสียงคำศัพท์ภาษาอังกฤษตามระดับอายุ (3–8 ปี) พร้อมให้คำชมและกำลังใจ",
      "เล่านิทาน ค้นหาการ์ตูน เพลงเด็ก และเล่นทายอะไรเอ่ยไม่ซ้ำข้อเดิม",
    ],
  },
};

function sanitizeSpeechKeepEmotionTag(text) {
  let t = String(text || "").trim();
  if (!t) return "";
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

function isStopOrMuteCommand(cleanMsg) {
  return /^(หยุดพูด|หยุดก่อน|พักก่อน|เงียบก่อน|ปิดเสียง|เบาเสียง|ไม่ต้องพูด|รอฟังก่อน|วางก่อน)$/i.test(
    String(cleanMsg || "").trim()
  );
}

function isLikelyBystanderNoise(cleanMsg, recentHistory) {
  const t = String(cleanMsg || "").trim();
  if (!t) return true;
  const isWakeOrDirect =
    /(ไซรัส|cyrus|บ้านเรา|banrao|นำทาง|แผนที่|ประปา|กองทุน|ฌาปนกิจ|ผู้ใหญ่บ้าน|อสม|วัด|โรงเรียน|ที่พัก|โรงแรม|ส่งต่องาน|ระบบ|อะไรเอ่ย|นิทาน|การ์ตูน|เพลง|ภาษาอังกฤษ|a-z)/i.test(
      t
    );
  if (!isWakeOrDirect && t.length <= 4 && /^(อืม|เออ|ห๊ะ|ใช่|เหรอ|อ้อ|มั้ง|นะ|เอ่อ|ฮะ|จ้า)$/i.test(t)) {
    return true;
  }
  if (recentHistory && !isWakeOrDirect && /^(ไปไหน|กินไร|ถึงยัง|รอแป๊บ|วางก่อน|คุยกับใคร)/i.test(t)) {
    return true;
  }
  return false;
}

function isChildUnderOrEqual8(persona, recentHistory = "", safeMsg = "") {
  const ageNum = Number(persona?.age);
  if (Number.isFinite(ageNum) && ageNum > 8) return false; // เกิน 8 ปี ไม่ใช้โหมดเด็กเล็ก
  if (Number.isFinite(ageNum) && ageNum > 0 && ageNum <= 8) return true;
  if (persona?.age_group === "child") return true;
  return /(นิทาน|การ์ตูน|เพลงเด็ก|อะไรเอ่ย|เล่นทาย|a-z|ภาษาอังกฤษเด็ก)/i.test(safeMsg) &&
    !/(ประปา|กองทุน|ฌาปนกิจ|ผู้ใหญ่บ้าน)/i.test(recentHistory);
}

function pickUnusedRiddle(ageNum, recentHistory) {
  const safeAge = Number.isFinite(ageNum) && ageNum > 0 ? ageNum : 5;
  const candidates = KIDS_RIDDLES.filter(
    (r) => r.minAge <= Math.max(safeAge, 5) && !recentHistory.includes(r.q)
  );
  const pool = candidates.length > 0 ? candidates : KIDS_RIDDLES;
  return pool[Math.floor(Math.random() * pool.length)];
}

function pickPlatformCardKey(cleanMsg) {
  const q = String(cleanMsg || "");
  if (/(ประปา|ค่าน้ำ|เบิกจ่าย|2 ใน 3|3 ใน 5|กองทุนหมู่บ้าน|เหรัญญิก)/i.test(q)) return "WATER_FUND";
  if (/(ฌาปนกิจ|แผนที่|ดาวเทียม|บ้านเลขที่|ประชากรแฝง|สิ่งปลูกสร้าง)/i.test(q)) return "FUNERAL_MAP";
  if (/(วัด|พระ|โรงเรียน|อสม|สุขภาพ|โรงแรม|รีสอร์ท|ห้องเช่า|ไรเดอร์|ส่งอาหาร)/i.test(q)) return "GOVERNANCE_HANDOVER";
  return "COMMUNITY_360";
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
  const safeMsg = String(cleanMsg || "").trim();

  // 0.0) คำสั่งหยุดพูด / ปิดเสียง / เบาเสียง: ทำตามทันทีและรอเรียกใหม่
  if (isStopOrMuteCommand(safeMsg)) {
    return {
      success: true,
      reply_speech: "",
      visual_stage: null,
      audio_control: { action: "MUTE_AND_STANDBY", standby_until_wake: true },
      voice_lock: { enabled: Boolean(speaker_lock?.enabled), mode: "WAKE_OR_DIRECT" },
    };
  }

  const recentHistory = (Array.isArray(messages) ? messages : [])
    .slice(-12)
    .map((m) => `${m.role === "user" ? "ผู้ใช้" : "ไซรัส"}: ${m.text}`)
    .join("\n");

  // 0.1) กรองเสียงคนข้างๆ แทรกเมื่อเปิดล็อกผู้พูด
  if (speaker_lock?.enabled && isLikelyBystanderNoise(safeMsg, recentHistory)) {
    return {
      success: true,
      ignored_bystander: true,
      reply_speech: "",
      visual_stage: null,
      voice_lock: { enabled: true, mode: "WAKE_OR_DIRECT" },
    };
  }

  // 1) ก่อน Login ห้ามสั่งซื้อสินค้า/จ่ายเงิน/ทำธุรกรรมหรือเปิดข้อมูลลับชุมชน
  if (
    /(โอนเงิน|ยอดเงินในกระเป๋า|ดูข้อมูลลูกบ้าน|ประชากรคนไหน|ยืนยันสั่งซื้อ|สั่งซื้อสินค้า|จ่ายเงิน|ชำระค่าน้ำ|เบิกเงินกองทุน)/i.test(
      safeMsg
    )
  ) {
    return {
      success: true,
      order_blocked_guest: true,
      reply_speech:
        "[happy] โหมดก่อนเข้าสู่ระบบยังสั่งซื้อหรือทำธุรกรรมไม่ได้นะครับ แนะนำให้ล็อกอินก่อน แล้วค่อยให้ผมช่วยต่อได้เลย สนใจดูภาพรวมระบบบริหารหมู่บ้านด้านไหนก่อนดีครับ",
      navigate_to: "/login",
      visual_stage: { mode: "INFO_CARD", card: FEATURE_CARDS.COMMUNITY_360 },
    };
  }

  const rawAgeGroup = user_persona?.age_group || "adult";
  const rawCallUser = sanitizeCallUser(user_persona?.call_user || "คุณ", rawAgeGroup);
  const ageNum = Number(user_persona?.age);
  const persona = {
    age_group: rawAgeGroup,
    age: Number.isFinite(ageNum) ? ageNum : null,
    culture: user_persona?.culture || "thai",
    cyrus_self: user_persona?.cyrus_self || "ไซรัส",
    call_user: rawCallUser,
    has_preferred_name:
      Boolean(user_persona?.has_preferred_name) &&
      rawCallUser !== "คุณ" &&
      rawCallUser !== "น้อง",
  };

  // ==================== โหมดพี่เลี้ยงเด็ก (อายุ <= 8 ปี เท่านั้น) ====================
  if (isChildUnderOrEqual8(persona, recentHistory, safeMsg)) {
    const levelKey = persona.age && persona.age >= 6 ? "junior" : "starter";
    const enWord = KIDS_EN_LEVELS[levelKey][Math.floor(Math.random() * KIDS_EN_LEVELS[levelKey].length)];
    const riddle = pickUnusedRiddle(persona.age || 5, recentHistory);
    const shouldSuggestParentLogin = messages.length >= 4 && messages.length % 6 === 0;

    const childSystemInstruction = `
คุณคือ "พี่ไซรัส" พี่เลี้ยงและเพื่อนเล่นใจดีสำหรับเด็กอายุไม่เกิน 8 ปี (ถ้ายังไม่รู้อายุให้เดาว่าเป็น 4–6 ปี)
สถานะ: เด็กยังไม่ลงทะเบียน (ห้ามชวนซื้อของเด็ดขาด)
คำเรียกน้อง: "${persona.call_user}" | ระดับภาษาอังกฤษ: ${levelKey === "starter" ? "อนุบาล 3-5 ปี" : "ประถมต้น 6-8 ปี"}

กติกาการคุยกับเด็ก:
1. พูดสั้น อบอุ่น สดใส ชื่นชมน้องเสมอเมื่อน้องตอบ ("เก่งมากเลย!", "สุดยอดไปเลยจ้า!") และจบด้วยคำถามชวนคุยสั้นๆ 1 ข้อ
2. **รู้จักน้องทีละคำถาม (ห้ามถามซ้ำกับประวัติที่ถามแล้ว):** ชื่อเล่น, ของกินที่ชอบ, กิจกรรมที่ชอบ, สีที่ชอบ, วัน/เดือน/ปีเกิด หรืออายุ
3. **กิจกรรมหลากหลายตามที่น้องสนใจ:**
   - เล่นปริศนา "อะไรเอ่ย" ตัวอย่างไม่ซ้ำข้อเดิม: "${riddle.q}" (เฉลย: ${riddle.a})
   - ฝึกภาษาอังกฤษ A–Z และออกเสียงช้าๆ เช่น ตัว ${enWord.letter}: ${enWord.word} อ่านว่า "${enWord.phonics}" แปลว่า "${enWord.meaning}"
   - ชวนฟังนิทาน ดูการ์ตูน หรือร้องเพลงเด็ก (ส่งคำค้นหาใน image_search_query)
4. ${shouldSuggestParentLogin ? "แทรกคำชวนคุณพ่อคุณแม่อย่างน่ารัก 1 ประโยคว่า 'ให้คุณพ่อคุณแม่ช่วยลงทะเบียนให้นะคะ พี่ไซรัสจะได้จำความชอบและช่วยดูแลน้องได้เต็มที่เลย!'" : "ไม่ต้องพูดเรื่องลงทะเบียนในรอบนี้"}
5. ใส่แท็กอารมณ์ [story] หรือ [happy] นำหน้าเสมอ

ตอบเป็น JSON เท่านั้น:
{
  "reply_speech": "[happy] คำพูดอบอุ่นสั้นๆ + คำชม + คำถามนำ 1 ข้อ",
  "activity_type": "CHAT" | "RIDDLE" | "ENGLISH_AZ" | "STORY" | "CARTOON" | "SONG",
  "image_search_query": "คำค้นหาภาพประกอบภาษาอังกฤษสำหรับ Google Image เช่น cute snail cartoon illustration",
  "youtube_query": null
}`;

    const ai = await callGeminiJSON({
      apiKey,
      systemInstruction: childSystemInstruction,
      parts: [{ text: `บทสนทนาล่าสุด:\n${recentHistory || "(เพิ่งเจอกันครั้งแรก)"}\nน้องพูดว่า: "${safeMsg}"` }],
    });

    const speech = polishThaiReply(
      ai.reply_speech || `[happy] เก่งมากเลยค่ะ${persona.call_user} วันนี้อยากเล่นทายอะไรเอ่ย หรือฝึกตัว ${enWord.letter} ${enWord.word} กับพี่ไซรัสดีคะ`,
      persona
    );

    const isRiddle = ai.activity_type === "RIDDLE" || /(อะไรเอ่ย|ทายปัญหา|เล่นทาย)/i.test(safeMsg);
    const visualStage = ai.youtube_query
      ? {
          mode: "YOUTUBE_PLAYER",
          aspect_ratio: "16:9",
          query: ai.youtube_query,
          search_url: `https://www.youtube.com/results?search_query=${encodeURIComponent(ai.youtube_query)}`,
        }
      : {
          mode: "INFO_CARD",
          card: {
            badge: isRiddle ? `อะไรเอ่ย • ${riddle.category}` : `พี่ไซรัส • ภาษาอังกฤษ ${levelKey === "starter" ? "ง่าย" : "กลาง"}`,
            title: isRiddle ? riddle.q : `${enWord.letter} — ${enWord.word} (${enWord.meaning})`,
            points: isRiddle
              ? ["ลองทายดูสิคะว่าคืออะไรเอ่ย?", "ถ้าอยากได้คำใบ้หรือเฉลย บอกพี่ไซรัสได้เลยจ้า"]
              : [`ออกเสียง: ${enWord.phonics}`, "ลองพูดตามพี่ไซรัสช้าๆ นะคะ เก่งมาก!"],
            image_search_query: ai.image_search_query || riddle.imgQuery,
            google_image_url: `https://www.google.com/search?tbm=isch&safe=active&q=${encodeURIComponent(
              ai.image_search_query || riddle.imgQuery
            )}`,
          },
        };

    return {
      success: true,
      kids_mode: true,
      guest_readonly_commerce: true,
      reply_speech: speech,
      visual_stage: visualStage,
      voice_lock: { enabled: Boolean(speaker_lock?.enabled), mode: "WAKE_OR_DIRECT" },
    };
  }

  // ==================== โหมดผู้ใหญ่ / ผู้นำชุมชน (แนะนำระบบบ้านเรา 360°) ====================
  const wantsShopOrNav = /(ร้าน|ของกิน|อาหาร|นำทาง|แผนที่|เส้นทาง|พาไป)/i.test(safeMsg);
  let liveShops = [];
  if (wantsShopOrNav && pgPool) {
    const hasGps = Boolean(
      user_gps && Number.isFinite(Number(user_gps.lat)) && Number.isFinite(Number(user_gps.lng))
    );
    const shopResult = await searchShopsWithDetails(pgPool, {
      keyword: safeMsg,
      userLat: hasGps ? Number(user_gps.lat) : null,
      userLng: hasGps ? Number(user_gps.lng) : null,
      limit: 5,
    });
    liveShops = shopResult?.shops || [];
  }

  const shopsBrief = liveShops.map((s) => ({
    id: s.shop_id,
    name: s.shop_name,
    type: s.shop_type_name,
    dist_km: s.distance_km,
    lat: s.lat ?? null,
    lng: s.lng ?? null,
  }));

  const systemInstruction = `
คุณคือ "${persona.cyrus_self}" ผู้ช่วยประจำแพลตฟอร์ม "บ้านเรา" (Banrao.life) — ระบบบริหารชุมชน 360 องศาสำหรับผู้นำชุมชน ผู้ใหญ่บ้าน คณะกรรมการ และประชาชน
สถานะตอนนี้: ผู้เยี่ยมชมก่อนเข้าสู่ระบบ (ห้ามชวนซื้อสินค้าซ้ำซาก และห้ามยืนยันว่าสั่งซื้อได้ก่อนล็อกอิน)
ผู้คุย: กลุ่มวัย ${persona.age_group} | ภาษา/วัฒนธรรม ${persona.culture} | คำเรียก "${persona.call_user}"

กรอบระบบบ้านเรา:
- บริหารงบประมาณและโครงการโปร่งใสบน Cloud เชื่อมผู้บังคับบัญชาตั้งแต่หมู่บ้าน ตำบล อำเภอ จังหวัด จนถึงประเทศ
- ระบบส่งต่องานอัตโนมัติเมื่อหมดวาระ โยกย้าย หรือปลด ข้อมูลไม่หาย
- แผนที่ดาวเทียมปักพิกัดบ้านเลขที่ สิ่งปลูกสร้าง ร้านค้า วัด โรงเรียน โรงงาน ราชการ ที่พัก และดูประชากร/ประชากรแฝงเรียลไทม์
- ประปาหมู่บ้าน (ใบแจ้งหนี้/ใบเสร็จเรียลไทม์ แยกบทบาทประธาน เหรัญญิก คนเก็บค่าน้ำ เงินสด/Wallet)
- กองทุนหมู่บ้าน + อนุมัติ 2 ใน 3 หรือ 3 ใน 5 คน และกองทุนฌาปนกิจออนไลน์
- วัด โรงเรียน อสม. ที่พัก/จองห้อง ร้านค้าและไรเดอร์ใน/ข้ามหมู่บ้าน

กติกา: ตอบสั้น กระชับ 1-3 ประโยค เหมือนคนนั่งคุยกัน หลีกเลี่ยงคำซ้ำซาก จบด้วยคำถามนำ 1 ข้อ และใส่แท็กอารมณ์นำหน้า [happy], [whisper], [story], [sad], [shout], [elderly]

ตอบเป็น JSON เท่านั้น:
{
  "reply_speech": "[happy] คำตอบสั้นๆ + คำถามนำ 1 ข้อ",
  "visual_mode": "NONE" | "FEATURE_CARD" | "SHOP_LIST" | "SHOP_DETAIL" | "IN_APP_NAV",
  "feature_card_key": null | "COMMUNITY_360" | "WATER_FUND" | "FUNERAL_MAP" | "GOVERNANCE_HANDOVER" | "COMMERCE" | "KIDS",
  "focus_shop_id": null
}`;

  const ai = await callGeminiJSON({
    apiKey,
    systemInstruction,
    parts: [
      {
        text: `บริบทระบบร้านค้า (เฉพาะตอนถูกถาม): ${JSON.stringify(shopsBrief)}\nบทสนทนาล่าสุด:\n${recentHistory || "(เริ่มคุยครั้งแรก)"}\nข้อความล่าสุด: "${safeMsg}"`,
      },
    ],
  });

  const fallbackKey = pickPlatformCardKey(safeMsg);
  const replySpeech = polishThaiReply(
    ai.reply_speech ||
      `[happy] บ้านเราเป็นระบบบริหารชุมชน 360 องศาที่เชื่อมงานผู้นำ กองทุน แผนที่บ้านเลขที่ และบริการชาวบ้านไว้บนคลาวด์ครับ อยากเริ่มฟังเรื่องประปา กองทุน 2 ใน 3 หรือผังหมู่บ้านก่อนดีครับ`,
    persona
  );

  let visualStage = null;
  const vMode = String(ai.visual_mode || "FEATURE_CARD").toUpperCase();
  const wantsMap = /(นำทาง|แผนที่|เส้นทาง|พาไป|ไปยังไง|กี่เมตร|กี่กิโล)/i.test(safeMsg);
  const focusedShop = liveShops.find((s) => s.shop_id === ai.focus_shop_id) || liveShops[0] || null;

  if (wantsMap && focusedShop) {
    visualStage = {
      mode: "IN_APP_NAV",
      shop: hasValidCoords(focusedShop)
        ? { ...focusedShop, lat: Number(focusedShop.lat), lng: Number(focusedShop.lng) }
        : focusedShop,
    };
  } else if (vMode === "SHOP_DETAIL" && focusedShop) {
    visualStage = { mode: "SHOP_DETAIL", shop: focusedShop };
  } else if (vMode === "SHOP_LIST" && liveShops.length > 0) {
    visualStage = { mode: "SHOP_LIST", shops: liveShops };
  } else if (vMode !== "NONE") {
    const cardKey = FEATURE_CARDS[ai.feature_card_key] ? ai.feature_card_key : fallbackKey;
    visualStage = { mode: "INFO_CARD", card: FEATURE_CARDS[cardKey] };
  }

  return {
    success: true,
    guest_readonly_commerce: true,
    reply_speech: replySpeech,
    visual_stage: visualStage,
    voice_lock: { enabled: Boolean(speaker_lock?.enabled), mode: "WAKE_OR_DIRECT" },
  };
}

module.exports = { handleGuestCyrusChat };
