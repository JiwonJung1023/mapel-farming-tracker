const { onRequest } = require("firebase-functions/v2/https");
const { defineSecret } = require("firebase-functions/params");
const axios = require("axios");
const { initializeApp } = require("firebase-admin/app");
const { getFirestore } = require("firebase-admin/firestore");

initializeApp();
const db = getFirestore();

const NEXON_API_KEY = defineSecret("NEXON_API_KEY");
const BASE = "https://open.api.nexon.com/maplestory/v1";
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;

async function getOcid(nickname, headers) {
  try {
    const res = await axios.get(`${BASE}/id`, { headers, params: { character_name: nickname } });
    return res.data.ocid;
  } catch (e) {
    const status = e.response?.status;
    if (status === 400 || status === 404) {
      const err = new Error("캐릭터를 찾을 수 없습니다");
      err.isNotFound = true;
      throw err;
    }
    throw e;
  }
}

function getDate() {
  const d = new Date();
  const kst = new Date(d.getTime() + 9 * 60 * 60 * 1000);
  kst.setDate(kst.getDate() - 1);
  return kst.toISOString().slice(0, 10);
}

function getDateMinus(days) {
  const d = new Date();
  const kst = new Date(d.getTime() + 9 * 60 * 60 * 1000);
  kst.setDate(kst.getDate() - days);
  return kst.toISOString().slice(0, 10);
}

// 날짜 재시도: 어제 → 그저께 순으로 시도
async function fetchWithDateRetry(urls, headers) {
  const dates = [getDateMinus(1), getDateMinus(2), getDateMinus(3)];
  let lastErr;
  for (const date of dates) {
    try {
      const results = await Promise.all(
        urls.map(url => axios.get(url.path, { headers, params: { ocid: url.ocid, date } }))
      );
      return results;
    } catch (e) {
      lastErr = e;
      // 날짜 오류인 경우만 재시도 (그 외 에러는 바로 throw)
      if (e.response?.status !== 400 && e.response?.status !== 404) throw e;
    }
  }
  throw lastErr;
}

async function getCache(collection, key) {
  try {
    const doc = await db.collection(collection).doc(key).get();
    if (!doc.exists) return null;
    const data = doc.data();
    if (Date.now() - data.cachedAt > CACHE_TTL_MS) return null;
    return data.payload;
  } catch { return null; }
}

async function setCache(collection, key, payload) {
  try {
    await db.collection(collection).doc(key).set({ payload, cachedAt: Date.now() });
  } catch (e) { console.error("Cache write error:", e.message); }
}

exports.getCharacterInfo = onRequest(
  { secrets: [NEXON_API_KEY], cors: true },
  async (req, res) => {
    const nickname = req.query.nickname?.trim();
    if (!nickname) return res.status(400).json({ error: "닉네임을 입력해주세요" });

    const cacheKey = nickname.toLowerCase();
    const cached = await getCache("characterCache", cacheKey);
    if (cached) return res.json({ ...cached, _cached: true });

    const headers = { "x-nxopen-api-key": NEXON_API_KEY.value() };
    try {
      const ocid = await getOcid(nickname, headers);

      const [basicRes, unionRes] = await fetchWithDateRetry([
        { path: `${BASE}/character/basic`, ocid },
        { path: `${BASE}/user/union`,      ocid },
      ], headers);

      const payload = {
        nickname:   basicRes.data.character_name,
        job:        basicRes.data.character_class,
        level:      basicRes.data.character_level,
        world:      basicRes.data.world_name,
        guild:      basicRes.data.character_guild_name || "없음",
        image:      basicRes.data.character_image,
        unionLevel: unionRes.data.union_level,
        unionGrade: unionRes.data.union_grade,
      };
      await setCache("characterCache", cacheKey, payload);
      return res.json(payload);
    } catch (e) {
      if (e.isNotFound || e.response?.status === 404)
        return res.status(404).json({ error: "존재하지 않는 캐릭터입니다. 닉네임을 확인해주세요." });
      if (e.response?.status === 429)
        return res.status(429).json({ error: "요청이 너무 많습니다. 잠시 후 다시 시도해주세요." });
      console.error("getCharacterInfo error:", e.message, e.response?.data);
      return res.status(500).json({ error: "서버 오류가 발생했습니다. 잠시 후 다시 시도해주세요." });
    }
  }
);

exports.getCharacterDetail = onRequest(
  { secrets: [NEXON_API_KEY], cors: true },
  async (req, res) => {
    const nickname = req.query.nickname?.trim();
    if (!nickname) return res.status(400).json({ error: "닉네임을 입력해주세요" });

    const cacheKey = nickname.toLowerCase();
    const cached = await getCache("characterDetailCache", cacheKey);
    if (cached) return res.json({ ...cached, _cached: true });

    const headers = { "x-nxopen-api-key": NEXON_API_KEY.value() };
    try {
      const ocid = await getOcid(nickname, headers);

      const [basicRes, statRes, equipRes, unionRes] = await fetchWithDateRetry([
        { path: `${BASE}/character/basic`,          ocid },
        { path: `${BASE}/character/stat`,           ocid },
        { path: `${BASE}/character/item-equipment`, ocid },
        { path: `${BASE}/user/union`,               ocid },
      ], headers);
      const stats = {};
      (statRes.data.final_stat || []).forEach(s => { stats[s.stat_name] = s.stat_value; });
      const SLOTS = ["무기","모자","상의","하의","장갑","망토","신발","어깨장식","반지1","반지2","반지3","반지4","펜던트","펜던트2","벨트","귀걸이","눈장식","얼굴장식","뱃지","엠블렘","보조무기","포켓 아이템","훈장"];
      const equipment = {};
      (equipRes.data.item_equipment || []).forEach(item => {
        if (SLOTS.includes(item.item_equipment_slot)) {
          equipment[item.item_equipment_slot] = {
            name:        item.item_name,
            icon:        item.item_icon,
            starforce:   item.starforce,
            potential1:  item.potential_option_1,
            potential2:  item.potential_option_2,
            potential3:  item.potential_option_3,
            additional1: item.additional_potential_option_1,
            additional2: item.additional_potential_option_2,
            grade:       item.potential_option_grade,
          };
        }
      });
      const payload = {
        nickname:   basicRes.data.character_name,
        job:        basicRes.data.character_class,
        level:      basicRes.data.character_level,
        world:      basicRes.data.world_name,
        guild:      basicRes.data.character_guild_name || "없음",
        image:      basicRes.data.character_image,
        unionLevel: unionRes.data.union_level,
        unionGrade: unionRes.data.union_grade,
        stats,
        equipment,
      };
      await setCache("characterDetailCache", cacheKey, payload);
      return res.json(payload);
    } catch (e) {
      if (e.isNotFound || e.response?.status === 404)
        return res.status(404).json({ error: "존재하지 않는 캐릭터입니다. 닉네임을 확인해주세요." });
      if (e.response?.status === 429)
        return res.status(429).json({ error: "요청이 너무 많습니다. 잠시 후 다시 시도해주세요." });
      console.error("getCharacterDetail error:", e.message, e.response?.data);
      return res.status(500).json({ error: "서버 오류가 발생했습니다. 잠시 후 다시 시도해주세요." });
    }
  }
);
