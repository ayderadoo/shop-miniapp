// Общая логика импорта Pinduoduo: ссылка/скриншоты → данные → карточка RAMP.
// Модуль не зависит от Deno/Supabase: только fetch, JSON и чистые функции.
// Поэтому его можно проверять обычным Node (см. tests/pdd-v2.test.mjs).

export class PddError extends Error {}

export type PddRef = { goodsId?: string; url?: string };

const PDD_HOST = /(?:^|\.)(?:yangkeduo|pinduoduo|pdd)\.(?:com|cn)$|(?:^|\.)pinduoduo\.net$/i;
const CJK = /[\u3400-\u9fff]/;
const BANNED = /(pinduoduo|пиндодо|китайск[а-я]*|китайц[а-я]*|китай|маркетплейс|продавц[а-я]*|магазин[а-я]*|фабрик[а-я]*|акци[яи]|скидк[а-я]*|распродаж[а-я]*|оригинал[а-я]*|новинк[а-я]*|хит[а-я]*|происхожден[а-я]*|страна производств[а-я]*|产地|发货地)/i;

export function findPddRefs(text: string): PddRef[] {
  const out: PddRef[] = [];
  const seen = new Set<string>();
  for (const m of String(text ?? "").matchAll(/https?:\/\/[^\s<>"'«»()]+/gi)) {
    const url = m[0].replace(/[),.;]+$/, "");
    let host = "";
    try { host = new URL(url).hostname; } catch { continue; }
    if (!PDD_HOST.test(host)) continue;
    const id = goodsIdFromUrl(url);
    const key = id || url;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(id ? { goodsId: id, url } : { url });
  }
  if (!out.length) {
    const bare = String(text ?? "").trim().match(/^\d{9,15}$/);
    if (bare) out.push({ goodsId: bare[0] });
  }
  return out;
}

export function goodsIdFromUrl(url: string): string | null {
  const m = String(url).match(/[?&#](?:goods_id|goodsId)=(\d{6,15})/);
  return m ? m[1] : null;
}

export function pddUrl(goodsId: string) {
  return `https://mobile.yangkeduo.com/goods.html?goods_id=${goodsId}`;
}

// Короткая ссылка ?ps= отвечает 307 на полную, где уже есть goods_id. Вход не нужен.
export async function resolveGoodsId(url: string, f: typeof fetch = fetch): Promise<string> {
  let current = url;
  for (let hop = 0; hop < 4; hop++) {
    let host = "";
    try { host = new URL(current).hostname; } catch { throw new PddError("Неверная ссылка Pinduoduo."); }
    if (!PDD_HOST.test(host)) throw new PddError("Ссылка должна вести на Pinduoduo.");
    const direct = goodsIdFromUrl(current);
    if (direct) return direct;
    let res: Response;
    try {
      res = await f(current, {
        redirect: "manual",
        signal: AbortSignal.timeout(10000),
        headers: { "User-Agent": "Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 Chrome/131.0 Mobile Safari/537.36" },
      });
    } catch {
      throw new PddError("Не удалось открыть ссылку. Проверьте интернет и попробуйте ещё раз.");
    }
    const location = res.headers.get("location");
    if (location) {
      await res.body?.cancel();
      const next = new URL(location, current);
      if (!PDD_HOST.test(next.hostname)) throw new PddError("Pinduoduo перенаправил ссылку на неожиданный сайт.");
      current = next.toString();
      continue;
    }
    const body = await res.text();
    if (/安全验证|verify you are human|captcha/i.test(body.slice(0, 3000))) {
      throw new PddError("Pinduoduo просит проверку. Пришлите скриншоты товара — разберу их.");
    }
    const m = body.match(/goods_id["'=:\s]+(\d{6,15})/);
    if (m) return m[1];
    break;
  }
  throw new PddError("Не смог достать номер товара из ссылки. Пришлите ссылку «Поделиться → Скопировать ссылку» или скриншоты.");
}

// ---------- TMAPI ----------
export async function fetchTmapiItem(goodsId: string, apiKey: string, f: typeof fetch = fetch): Promise<any> {
  if (!apiKey) throw new PddError("TMAPI не настроен.");
  let res: Response;
  try {
    res = await f(`https://api.tmapi.top/pdd/item_detail?item_id=${encodeURIComponent(goodsId)}`, {
      headers: { apikey: apiKey },
      signal: AbortSignal.timeout(25000),
    });
  } catch {
    throw new PddError("TMAPI не ответил за 30 секунд. Попробуйте ещё раз.");
  }
  const json: any = await res.json().catch(() => null);
  if (!json) throw new PddError(`TMAPI вернул ошибку HTTP ${res.status}.`);
  if (json.code === 200 && json.data) return json.data;
  const msg = String(json.msg || json.message || "");
  if (json.code === 4393 || /quota/i.test(msg)) {
    throw new PddError("TMAPI: закончилась квота на ключе. Пришлите скриншоты товара — разберу их.");
  }
  if (/key|auth/i.test(msg) || res.status === 401 || res.status === 403) {
    throw new PddError(`TMAPI не принял ключ: ${msg || res.status}.`);
  }
  throw new PddError(`TMAPI: ${msg || "ошибка"} (код ${json.code ?? res.status}). Возможно, товар снят с продажи.`);
}

// ---------- Jina Reader (бесплатный резерв) ----------
export async function fetchJinaItem(url: string, f: typeof fetch = fetch): Promise<any> {
  let res: Response;
  try {
    res = await f(`https://r.jina.ai/${url}`, {
      headers: { Accept: "text/plain", "User-Agent": "Mozilla/5.0" },
      signal: AbortSignal.timeout(25000),
    });
  } catch {
    throw new PddError("Не удалось открыть страницу товара. Пришлите скриншоты — разберу их.");
  }
  if (!res.ok) throw new PddError(`Не удалось открыть ссылку: ${res.status}.`);
  const text = await res.text();
  const head = text.slice(0, 3500);
  if (/Warning: This page maybe requiring CAPTCHA|安全验证|verify you are human|captcha/i.test(head)) {
    throw new PddError("Pinduoduo просит проверку. Пришлите скриншоты товара — разберу их.");
  }
  const title = ((/^Title:\s*(.+)$/m.exec(text) ?? [])[1] || (/(?:^|\n)#\s+(.+)/.exec(text) ?? [])[1] || "")
    .replace(/\s*[-–—|｜].*$/, "").trim();
  if (!title || /^(pinduoduo|拼多多|登录|phone sign-in|sign in)$/i.test(title)) {
    throw new PddError("Pinduoduo не отдал карточку без входа. Пришлите скриншоты товара — разберу их.");
  }
  const prices = [...text.matchAll(/[¥￥]\s*([0-9]+(?:[.,][0-9]+)?)/g)]
    .map(m => Number(m[1].replace(",", ".")))
    .filter(n => Number.isFinite(n) && n > 0 && n < 1_000_000);
  const images = [
    ...[...text.matchAll(/!\[[^\]]*\]\((https?:\/\/[^)\s]+)\)/g)].map(m => m[1]),
    ...[...text.matchAll(/<img[^>]+src=["'](https?:\/\/[^"']+)["']/gi)].map(m => m[1]),
  ].filter(u => /^https:\/\//i.test(u) && /\.(jpe?g|png|webp)(\?|$)/i.test(u));
  const details = text
    .replace(/^Title:.*$/m, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
    .slice(0, 4000);
  return {
    source: "jina",
    goods_id: goodsIdFromUrl(url) || undefined,
    title,
    price: prices.length ? Math.min(...prices) : 0,
    images: [...new Set(images)].slice(0, 10),
    details,
    url,
  };
}

export async function fetchPddItem(ref: PddRef, opts: { tmapiKey?: string; f?: typeof fetch } = {}) {
  const f = opts.f ?? fetch;
  const goodsId = ref.goodsId || await resolveGoodsId(ref.url!, f);
  const url = pddUrl(goodsId);
  if (opts.tmapiKey) {
    return { goodsId, source: "tmapi" as const, raw: await fetchTmapiItem(goodsId, opts.tmapiKey, f), url };
  }
  return { goodsId, source: "jina" as const, raw: await fetchJinaItem(url, f), url };
}

// ---------- Gemini: текстовая карточка ----------
export const GEMINI_MODELS = [
  "gemini-3.5-flash", "gemini-3.1-flash", "gemini-3.5-flash-lite", "gemini-3.1-flash-lite",
  "gemini-2.5-flash", "gemini-2.0-flash",
];
export const VISION_MODELS = ["gemini-3.5-flash", "gemini-3.1-flash", "gemini-2.5-flash", "gemini-2.0-flash"];

const AI_SCHEMA = {
  type: "OBJECT",
  properties: {
    title: { type: "STRING", description: "Короткое понятное название на русском, до 70 символов, без маркетинга" },
    description: { type: "STRING", description: "2–4 предложения: что это, для чего, главные особенности. На «вы», без эмодзи" },
    category: { type: "STRING", description: "Категория магазина на русском, 1–3 слова" },
    specs: { type: "ARRAY", items: { type: "OBJECT", properties: { name: { type: "STRING" }, value: { type: "STRING" } }, required: ["name", "value"] } },
    dims: { type: "ARRAY", description: "Перевод названий измерений вариантов", items: { type: "OBJECT", properties: { cn: { type: "STRING" }, ru: { type: "STRING" } }, required: ["cn", "ru"] } },
    values: { type: "ARRAY", description: "Перевод КАЖДОГО значения варианта", items: { type: "OBJECT", properties: { cn: { type: "STRING" }, ru: { type: "STRING" } }, required: ["cn", "ru"] } },
    material: { type: "STRING", description: "Материал(ы) по-русски; пусто, если не указан" },
    dimensions: { type: "STRING", description: "Размеры/габариты с единицами или размерная сетка; пусто, если нет" },
    capacity: { type: "STRING", description: "Объём, ёмкость, память, мощность с единицами; пусто, если неприменимо" },
    package: { type: "STRING", description: "Комплектация: что входит, сколько штук; пусто, если не указано" },
    care: { type: "STRING", description: "Уход/рекомендации по стирке и эксплуатации; пусто, если нет" },
    weight_kg: { type: "NUMBER", description: "Максимально возможный вес одной единицы с упаковкой, кг, вверх до 0.1" },
    notes: { type: "ARRAY", items: { type: "STRING" }, description: "0–4 коротких предупреждения, только если реально важно" },
  },
  required: ["title", "description", "category", "specs", "dims", "values", "material", "dimensions", "capacity", "package", "care", "weight_kg", "notes"],
};

const AI_PROMPT = `Ты — помощник байера магазина RAMP в Узбекистане. Магазин перепродаёт товары, у него нет своего бренда и склада.
По данным товара (JSON или скриншотам) подготовь карточку на грамотном русском языке.

Стиль RAMP: дружелюбно, коротко и по делу, на «вы», без эмодзи, капса и восклицательных знаков.
Описание — 2–4 предложения: что это, чем удобно, для кого. Без рекламных штампов.

Правила:
- Название по-русски, до 70 символов. Латинские буквы только для бренда или стандарта (USB, Type-C, Bluetooth).
- Не рекламируй магазины, продавцов, фабрики и площадку. Не упоминай Pinduoduo, Китай, маркетплейс, продавца, магазин, фабрику, акции, скидки, распродажи, отзывы, доставку и возвраты.
- Не пиши «новинка», «хит», «оригинал», «субсидия», «бесплатная доставка».
- Если бренд неизвестен — не указывай его.
- Технические термины переводи точно: материал, мощность, размеры, ёмкость, напряжение.
- specs: 3–8 полезных характеристик. Не включай «место происхождения», «место отправки», «бренд», если бренд неизвестен.
- dims/values: переведи названия измерений вариантов и каждое значение кратко (цвет, размер, комплектация). Размеры одежды (S/M/L/XL) оставь как есть, добавь ростовку, если указана.
- material, dimensions, capacity, package, care: заполняй только из данных и по фото; если данных нет — пустая строка, не выдумывай цифры.
- weight_kg: МАКСИМАЛЬНО возможный вес одной единицы с упаковкой для самого тяжёлого варианта, с запасом, вверх до 0.1 кг.
- notes: 0–4 коротких предупреждения, только если реально важно: маломерит, китайская вилка/220 В, продаётся упаковкой/набором, хрупкое, жидкость/батарейка (ограничения карго), предзаказ. Без общих фраз.
- Не выдумывай характеристики, которых нет в данных.
Не упоминай название исходной площадки или магазина.`;

export function aiInput(raw: any) {
  const { dims, skus } = parseSkus(raw);
  const values = [...new Set(skus.flatMap(s => s.values))].slice(0, 120);
  return {
    title: raw?.title,
    details: String(raw?.details || raw?.description || "").slice(0, 3500),
    props: (Array.isArray(raw?.product_props) ? raw.product_props : []).map((p: any) => `${p.key}: ${(Array.isArray(p.values) ? p.values : []).join(", ")}`).slice(0, 30),
    variant_dims: dims,
    variant_values: values,
    price_yuan: raw?.price_info ? [raw.price_info.min_onsale_group_price, raw.price_info.max_onsale_group_price] : raw?.price,
    presale: raw?.is_pre_sale ? raw?.pre_sale_stamp || true : false,
  };
}

export async function aiCard(raw: any, apiKey: string, models = GEMINI_MODELS, f: typeof fetch = fetch, log?: (...a: unknown[]) => void) {
  if (!apiKey) return null;
  if (!models?.length) models = GEMINI_MODELS;
  const body = JSON.stringify({
    systemInstruction: { parts: [{ text: AI_PROMPT }] },
    contents: [{ role: "user", parts: [{ text: JSON.stringify(aiInput(raw)) }] }],
    generationConfig: { responseMimeType: "application/json", responseSchema: AI_SCHEMA, temperature: 0.25 },
  });
  for (const model of models) {
    try {
      const res = await f(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-goog-api-key": apiKey },
        body,
        signal: AbortSignal.timeout(12000),
      });
      const json: any = await res.json();
      const text = json?.candidates?.[0]?.content?.parts?.map((p: any) => p.text || "").join("");
      if (!res.ok || !text) {
        log?.("gemini", model, res.status, JSON.stringify(json?.error || json).slice(0, 300));
        if (res.status === 401 || res.status === 403) break;
        continue;
      }
      const card = JSON.parse(text);
      if (card?.title) return { ...card, model };
    } catch (e) {
      log?.("gemini", model, String(e));
    }
  }
  return null;
}

// ---------- Gemini vision: скриншоты ----------
const SHOT_SCHEMA = {
  type: "OBJECT",
  properties: {
    title_cn: { type: "STRING", description: "Название товара как на скриншоте (по-китайски)" },
    title: AI_SCHEMA.properties.title,
    description: AI_SCHEMA.properties.description,
    category: AI_SCHEMA.properties.category,
    specs: AI_SCHEMA.properties.specs,
    variant_dim: { type: "STRING", description: "Название измерения, от которого зависит цена (Цвет, Модель, Комплект…), по-русски" },
    variants: {
      type: "ARRAY",
      description: "Варианты, от которых зависит цена; если цена одна — один элемент",
      items: {
        type: "OBJECT",
        properties: {
          name: { type: "STRING", description: "Название варианта по-русски" },
          yuan: { type: "NUMBER", description: "Цена совместной покупки (拼单价) в юанях, ровно как на скриншоте; 0 если не видна" },
          available: { type: "BOOLEAN", description: "false, если помечено 售罄/已售完/缺货" },
        },
        required: ["name", "yuan", "available"],
      },
    },
    options: {
      type: "ARRAY",
      description: "Прочие выборы, не влияющие на цену (например, все размеры)",
      items: { type: "OBJECT", properties: { name: { type: "STRING" }, values: { type: "ARRAY", items: { type: "STRING" } } }, required: ["name", "values"] },
    },
    china_shipping_yuan: { type: "NUMBER", description: "Платная доставка по Китаю в юанях; 0 если 包邮 или не указано" },
    material: AI_SCHEMA.properties.material,
    dimensions: AI_SCHEMA.properties.dimensions,
    capacity: AI_SCHEMA.properties.capacity,
    package: AI_SCHEMA.properties.package,
    care: AI_SCHEMA.properties.care,
    weight_kg: AI_SCHEMA.properties.weight_kg,
    notes: AI_SCHEMA.properties.notes,
    missing: { type: "STRING", description: "Чего не хватает на скриншотах для точной цены (пусто, если всё есть)" },
  },
  required: ["title_cn", "title", "description", "category", "specs", "variant_dim", "variants", "options", "china_shipping_yuan", "material", "dimensions", "capacity", "package", "care", "weight_kg", "notes", "missing"],
};

const SHOT_PROMPT = `${AI_PROMPT}

Сейчас на входе не JSON, а скриншоты карточки товара (главный экран, окно выбора варианта, характеристики — в любом порядке).
Цены:
- Бери цену совместной покупки (拼单价, «发起拼单», крупная красная цена), а не 单独购买 и не зачёркнутую старую.
- Если в окне выбора у вариантов свои цены — перечисли каждый вариант со своей ценой.
- Если видна только вилка «¥A–¥B» без привязки к вариантам — один вариант «Базовая цена» с минимальной ценой и напиши в missing, что нужен скриншот окна выбора с ценами.
- Цифры переписывай точно, ничего не округляй и не придумывай.
- «起» после цены значит «от».
Размеры, не влияющие на цену, — в options. Подсказки вроде 偏小一码 — в notes (по-русски).
Название магазина, продавца, рейтинги, баннеры, акции и адрес доставки игнорируй; никогда не переноси их в карточку.`;

export function bytesToBase64(bytes: Uint8Array) {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

export async function readShots(images: { mime: string; data: string }[], apiKey: string, models = VISION_MODELS, f: typeof fetch = fetch, log?: (...a: unknown[]) => void) {
  if (!apiKey) throw new PddError("Не настроен ключ Gemini — скриншоты не могу прочитать. Пришлите ссылку или задайте GEMINI_API_KEY.");
  if (!models?.length) models = VISION_MODELS;
  const body = JSON.stringify({
    systemInstruction: { parts: [{ text: SHOT_PROMPT }] },
    contents: [{
      role: "user",
      parts: [
        ...images.map(i => ({ inline_data: { mime_type: i.mime, data: i.data } })),
        { text: "Скриншоты товара. Подготовь карточку." },
      ],
    }],
    generationConfig: { responseMimeType: "application/json", responseSchema: SHOT_SCHEMA, temperature: 0.1 },
  });
  for (const model of models.slice(0, 2)) {
    try {
      const res = await f(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-goog-api-key": apiKey },
        body,
        signal: AbortSignal.timeout(25000),
      });
      const json: any = await res.json();
      const text = json?.candidates?.[0]?.content?.parts?.map((p: any) => p.text || "").join("");
      if (!res.ok || !text) {
        log?.("vision", model, res.status, JSON.stringify(json?.error || json).slice(0, 300));
        if (res.status === 401 || res.status === 403) break;
        continue;
      }
      const card = JSON.parse(text);
      if (card?.title) return { ...shotToItem(card), model };
    } catch (e) {
      log?.("vision", model, String(e));
    }
  }
  return null;
}

export function shotToItem(card: any) {
  const variants = (Array.isArray(card?.variants) ? card.variants : []).filter((v: any) => v?.name);
  const raw = {
    source: "screenshot",
    title: card.title_cn || card.title,
    photo: card.photo,
    fare: String(Number(card.china_shipping_yuan) || 0),
    main_imgs: [],
    product_props: [],
    skus: variants.map((v: any) => ({
      props_names: `Вариант:${v.name}`,
      sale_price: String(Number(v.yuan) || 0),
      stock: v.available === false ? 0 : 1,
      status: 1,
    })),
  };
  const options = (Array.isArray(card?.options) ? card.options : []).filter((o: any) => o?.name && Array.isArray(o.values) && o.values.length);
  const soldOut = variants.filter((v: any) => v.available === false && !(Number(v.yuan) > 0)).map((v: any) => v.name);
  const ai = {
    title: card.title,
    description: card.description,
    category: card.category,
    specs: Array.isArray(card.specs) ? card.specs : [],
    dims: [{ cn: "Вариант", ru: card.variant_dim || "Вариант" }],
    values: [],
    options: options.map((o: any) => ({ name: String(o.name || ""), values: Array.isArray(o.values) ? o.values.map(String) : [] })),
    material: card.material,
    dimensions: card.dimensions,
    capacity: card.capacity,
    package: card.package,
    care: card.care,
    weight_kg: card.weight_kg,
    notes: [...(Array.isArray(card.notes) ? card.notes : []), ...(soldOut.length ? [`Нет в наличии: ${soldOut.join(", ")}`] : []), ...(card.missing ? [card.missing] : [])],
  };
  return { raw, ai };
}

// ---------- SKU и варианты ----------
export type Sku = { values: string[]; yuan: number; stock: number; available: boolean; img?: string };

export function parseSkus(raw: any): { dims: string[]; skus: Sku[] } {
  const dims: string[] = [];
  const skus: Sku[] = [];
  for (const s of Array.isArray(raw?.skus) ? raw.skus : []) {
    const parts = String(s.props_names || "").split(";").filter(Boolean).map((p: string) => {
      const i = p.indexOf(":");
      return i < 0 ? ["", p.trim()] : [p.slice(0, i).trim(), p.slice(i + 1).trim()];
    });
    parts.forEach(([k], i) => { if (!dims[i]) dims[i] = k; });
    const yuan = Number(s.sale_price || s.group_price || s.origin_price);
    if (!(yuan > 0)) continue;
    const stock = Number(s.stock ?? 0);
    skus.push({ values: parts.map(p => p[1]), yuan, stock, available: stock > 0 && Number(s.status ?? 1) === 1, img: s.sku_img });
  }
  if (!skus.length) {
    const yuan = Number(raw?.price || raw?.price_info?.price);
    const quantity = raw?.quantity == null ? null : Number(raw.quantity);
    if (yuan > 0) skus.push({
      values: [], yuan, stock: quantity ?? 0,
      available: raw?.is_item_onsale !== false && (quantity == null || quantity > 0),
    });
  }
  return { dims, skus };
}

function translationMap(ai: any) {
  const rows = Array.isArray(ai?.values) ? ai.values : [];
  return new Map<string, string>(rows.map((v: any) => [String(v?.cn ?? "").trim(), String(v?.ru ?? "").trim()]));
}

function dimTranslationMap(ai: any) {
  const rows = Array.isArray(ai?.dims) ? ai.dims : [];
  return new Map<string, string>(rows.map((v: any) => [String(v?.cn ?? "").trim(), String(v?.ru ?? "").trim()]));
}

function labelFor(sku: Sku, dims: string[], tr: Map<string, string>) {
  const values = sku.values.map(v => tr.get(String(v).trim()) || String(v).trim());
  if (!values.length) return "Вариант";
  return values.join(" / ").trim();
}

function cleanLabel(label: string, seen: Set<string>) {
  let out = label.replace(/\s+/g, " ").trim().slice(0, 60) || "Вариант";
  let n = 2;
  while (seen.has(out)) {
    const suffix = ` (${n++})`;
    out = (label.slice(0, 60 - suffix.length).trim() + suffix).slice(0, 60);
  }
  seen.add(out);
  return out;
}

export function buildOptions(priced: (Sku & { price: number; label: string })[], dims: string[], maxValues = 30, optionName = "Вариант") {
  if (priced.length <= 1) return [] as { name: string; values: { label: string; add: number }[] }[];
  const base = Math.min(...priced.map(p => p.price));
  const seen = new Set<string>();
  if (dims.length <= 1) {
    const byLabel = new Map<string, number>();
    for (const p of priced) {
      const label = p.label || "Вариант";
      const add = Math.max(0, p.price - base);
      if (!byLabel.has(label) || add < byLabel.get(label)!) byLabel.set(label, add);
    }
    const values = [...byLabel.entries()]
      .sort((a, b) => a[1] - b[1] || a[0].localeCompare(b[0]))
      .slice(0, maxValues)
      .map(([label, add]) => ({ label: cleanLabel(label, seen), add }));
    return values.length > 1 ? [{ name: optionName, values }] : [];
  }
  const byLabel = new Map<string, number>();
  for (const p of priced) {
    const add = Math.max(0, p.price - base);
    if (!byLabel.has(p.label) || add < byLabel.get(p.label)!) byLabel.set(p.label, add);
  }
  const values = [...byLabel.entries()]
    .sort((a, b) => a[1] - b[1] || a[0].localeCompare(b[0]))
    .slice(0, maxValues)
    .map(([label, add]) => ({ label: cleanLabel(label, seen), add }));
  return values.length > 1 ? [{ name: optionName, values }] : [];
}

// ---------- курсы и цена ----------
let rateCache: { at: number; cny: number; usd: number; source: string } | null = null;
const RATE_TTL_MS = 6 * 3600_000;
const FALLBACK_RATES = { cny: 1800, usd: 12700 };

export async function autoRates(f: typeof fetch = fetch, now = Date.now()) {
  if (rateCache && now - rateCache.at < RATE_TTL_MS) return rateCache;
  const get = async (url: string) => {
    const r = await f(url, { signal: AbortSignal.timeout(10000) });
    if (!r.ok) throw new Error(String(r.status));
    return r.json();
  };
  try {
    const [cny, usd]: any[] = await Promise.all([
      get("https://cbu.uz/ru/arkhiv-kursov-valyut/json/CNY/"),
      get("https://cbu.uz/ru/arkhiv-kursov-valyut/json/USD/"),
    ]);
    const c = Number(cny?.[0]?.Rate), u = Number(usd?.[0]?.Rate);
    if (c > 0 && u > 0) return rateCache = { at: now, cny: c, usd: u, source: `ЦБ Узбекистана на ${cny[0].Date}` };
  } catch { /* резервный источник ниже */ }
  try {
    const j: any = await get("https://open.er-api.com/v6/latest/USD");
    const u = Number(j?.rates?.UZS), c = u / Number(j?.rates?.CNY);
    if (u > 0 && c > 0) return rateCache = { at: now, cny: c, usd: u, source: "open.er-api.com" };
  } catch { /* ниже */ }
  throw new PddError("Не удалось получить курс автоматически. Задайте вручную: /rate 1800 и /usd 12700");
}

export type PddSettings = {
  rateCny: number | null;
  rateUsd: number | null;
  markupPct: number;
  cargoUsdPerKg: number;
  roundTo: number;
  geminiModels?: string[];
  visionModels?: string[];
};

export const DEFAULT_PDD_SETTINGS: PddSettings = {
  rateCny: null,
  rateUsd: null,
  markupPct: 30,
  cargoUsdPerKg: 9,
  roundTo: 1000,
  geminiModels: GEMINI_MODELS,
  visionModels: VISION_MODELS,
};

export async function currentRates(s: PddSettings, f: typeof fetch = fetch) {
  if (s.rateCny && s.rateUsd) return { cny: s.rateCny, usd: s.rateUsd, source: "заданы вручную" };
  try {
    const a = await autoRates(f);
    return {
      cny: s.rateCny ?? a.cny,
      usd: s.rateUsd ?? a.usd,
      source: s.rateCny || s.rateUsd ? `частично вручную, остальное — ${a.source}` : a.source,
    };
  } catch {
    return {
      cny: s.rateCny ?? FALLBACK_RATES.cny,
      usd: s.rateUsd ?? FALLBACK_RATES.usd,
      source: "резервный курс 1800 / 12 700",
    };
  }
}

export function priceUzs(yuan: number, weightKg: number, rates: { cny: number; usd: number }, s: PddSettings, fareYuan = 0) {
  const fare = Math.max(0, Number(fareYuan) || 0) * rates.cny;
  const goods = Math.max(0, Number(yuan) || 0) * rates.cny + fare;
  const cargo = Math.max(0, Number(weightKg) || 0) * s.cargoUsdPerKg * rates.usd;
  const step = s.roundTo > 0 ? s.roundTo : 1;
  const margin = goods * (s.markupPct / 100);
  return {
    cost: Math.round(goods + cargo),
    cargo: Math.round(cargo),
    fare: Math.round(fare),
    margin: Math.round(margin),
    price: Math.ceil((goods + margin + cargo) / step) * step,
  };
}

export function fmtSum(n: number) {
  return Math.round(Number(n) || 0).toString().replace(/\B(?=(\d{3})+(?!\d))/g, " ");
}

// ---------- карточка ----------
const CATEGORY_WEIGHTS: Record<string, number> = {
  "одежда": 0.5, "обувь": 1, "дом": 1.2, "гаджеты": 0.35, "аксессуары": 0.2,
  "красота": 0.4, "детям": 0.5, "детское": 0.5, "спорт": 0.8, "инструменты": 1.5, "электроника": 0.5,
};

export function defaultWeight(category: string) {
  const c = String(category || "").toLowerCase();
  for (const [key, value] of Object.entries(CATEGORY_WEIGHTS)) if (c.includes(key)) return value;
  return 0.6;
}

export function weightOf(raw: any, ai: any, category: string, manual?: number | null) {
  const clamp = (n: number) => Math.min(500, Math.max(0.01, Math.round(n * 100) / 100));
  if (manual && manual > 0) return { kg: clamp(manual), source: "manual" as const };
  const estimate = Number(ai?.weight_kg);
  if (estimate > 0) return { kg: clamp(estimate), source: "ai" as const };
  return { kg: clamp(defaultWeight(category)), source: "category" as const };
}

function stripBanned(text: string) {
  return String(text || "").split(/(?<=[.!?])\s+/)
    .filter(s => s.trim() && !BANNED.test(s) && !CJK.test(s))
    .join(" ").trim();
}

function cleanTitle(text: string) {
  return String(text || "")
    .replace(new RegExp(BANNED.source, "gi"), "")
    .replace(/\s{2,}/g, " ")
    .replace(/^[\s,.;:—–-]+|[\s,.;:—–-]+$/g, "")
    .trim();
}

function detectRestricted(text: string) {
  return /(батаре|аккумулятор|power\s*bank|повербанк|жидкост|аэрозол|спирт|магнит|порошок|лак|краск|духи|парфюм|батарейк)/i.test(text);
}

export type PddCard = {
  goodsId: string | null;
  source: "tmapi" | "jina" | "screenshot";
  title: string;
  sourceTitle?: string;
  description: string;
  category: string;
  specs: { name: string; value: string }[];
  options: { name: string; values: { label: string; add: number }[] }[];
  price: number;
  minPrice: number;
  maxPrice: number;
  variants: { label: string; price: number; yuan: number; available: boolean; add: number }[];
  weightKg: number;
  weightSource: "ai" | "category" | "manual";
  composition: string;
  care: string;
  deliveryMinDays: number;
  deliveryMaxDays: number;
  deliveryNote: string;
  inStock: boolean;
  notes: string[];
  images: string[];
  metrics: { sales?: number; comments?: number; shopRate?: number };
  model?: string;
  rates: { cny: number; usd: number; source: string };
  priceBreakdown: { goods: number; cargo: number; margin: number; price: number; fare?: number };
};

export function buildCard(input: {
  raw: any;
  ai: any;
  settings: PddSettings;
  rates: { cny: number; usd: number; source: string };
  goodsId?: string | null;
  source?: "tmapi" | "jina" | "screenshot";
  manualWeight?: number | null;
}): PddCard {
  const { raw, ai, settings, rates } = input;
  const aiTitleRaw = String(ai?.title || "");
  const aiTitle = CJK.test(aiTitleRaw) ? "" : cleanTitle(aiTitleRaw);
  const rawTitle = String(raw?.title || "").trim();
  const rawTitleClean = cleanTitle(rawTitle);
  let title = aiTitle || (rawTitleClean && !CJK.test(rawTitleClean) ? rawTitleClean : "Товар");
  title = (title || "Товар").slice(0, 200);
  const rawCategory = String(ai?.category || "Новинки").trim().slice(0, 60) || "Новинки";
  const category = CJK.test(rawCategory) || BANNED.test(rawCategory) ? "Новинки" : rawCategory;
  const description = stripBanned(String(ai?.description || "")).slice(0, 3000);
  const weight = weightOf(raw, ai, category, input.manualWeight);

  const { dims, skus } = parseSkus(raw);
  const tr = translationMap(ai);
  const dimTr = dimTranslationMap(ai);
  const priced = skus.map((s, i) => {
    const translated = labelFor(s, dims, tr);
    return {
      ...s,
      label: !translated || CJK.test(translated) ? `Вариант ${i + 1}` : translated,
      ...priceUzs(s.yuan, weight.kg, rates, settings, Number(raw?.fare) || 0),
    };
  });
  const live = priced.filter(p => p.available);
  const pool = live.length ? live : priced;
  const minPrice = pool.length ? Math.min(...pool.map(p => p.price)) : 0;
  const maxPrice = pool.length ? Math.max(...pool.map(p => p.price)) : 0;
  const base = pool.find(p => p.price === minPrice) || pool[0];
  // Если есть живые варианты — в каталог берём только их, иначе покупатель сможет заказать «нет в наличии».
  const priceOptionName = dims.length === 1 ? (dimTr.get(dims[0]) || "Вариант") : "Вариант";
  let options = buildOptions(live.length ? live : priced, dims, 30, priceOptionName);
  // Неценовые выборы из скриншота (размер, цвет без доплаты) тоже должны быть в карточке.
  if (Array.isArray(ai?.options)) {
    for (const option of ai.options) {
      if (options.length >= 6) break;
      const name = String(option?.name || "").trim().slice(0, 60);
      if (!name || CJK.test(name) || BANNED.test(name) || options.some(o => o.name.toLowerCase() === name.toLowerCase())) continue;
      const values = (Array.isArray(option?.values) ? option.values : [])
        .map((v: any) => String(v || "").trim().slice(0, 60))
        .filter((v: string) => v && !CJK.test(v) && !BANNED.test(v))
        .slice(0, 30);
      if (values.length < 2) continue;
      const uniqueValues = [...new Set<string>(values)];
      options.push({ name, values: uniqueValues.map((label: string) => ({ label, add: 0 })) });
    }
  }
  const variants = priced.map(p => ({ label: p.label, price: p.price, yuan: p.yuan, available: p.available, add: Math.max(0, p.price - minPrice) }));
  const inStock = raw?.is_item_onsale !== false && (priced.length ? live.length > 0 : true);

  const images = [...new Set([
    ...(Array.isArray(raw?.main_imgs) ? raw.main_imgs : []),
    ...(Array.isArray(raw?.images) ? raw.images : []),
    ...(typeof raw?.photo === "string" ? [raw.photo] : []),
  ].filter((u: any) => typeof u === "string" && /^https:\/\//i.test(u)))].slice(0, 10) as string[];

  const facts = [
    ["Материал", ai?.material],
    ["Размеры", ai?.dimensions],
    ["Объём / ёмкость", ai?.capacity],
    ["Комплектация", ai?.package],
    ["Уход", ai?.care],
  ].filter(([, v]) => String(v ?? "").trim()).map(([name, value]) => ({ name: String(name), value: String(value) }));
  const specs: { name: string; value: string }[] = [];
  for (const sp of [...facts, ...(Array.isArray(ai?.specs) ? ai.specs : [])]) {
    const name = String(sp?.name || "").trim().slice(0, 100);
    const value = String(sp?.value || "").trim().slice(0, 300);
    if (!name || !value || BANNED.test(name) || BANNED.test(value) || CJK.test(name) || CJK.test(value)) continue;
    if (specs.some(x => x.name.toLowerCase() === name.toLowerCase())) continue;
    specs.push({ name, value });
    if (specs.length >= 12) break;
  }

  const notes = (Array.isArray(ai?.notes) ? ai.notes : [])
    .map((n: any) => String(n || "").trim())
    .filter((n: string) => n && !BANNED.test(n) && !CJK.test(n))
    .slice(0, 4);
  if (notes.length && specs.length < 12) {
    specs.push({ name: "Важно", value: notes.join("; ").slice(0, 300) });
  }

  const restrictedText = [title, description, raw?.title, raw?.details, ...notes].join(" ");
  const restricted = detectRestricted(restrictedText);
  const deliveryMinDays = restricted ? 21 : 6;
  const deliveryMaxDays = restricted ? 24 : 8;
  const deliveryNote = restricted ? "Товар с ограничениями по авиаперевозке — точный срок уточним при оформлении." : "";

  let sales = Number(raw?.sale_count);
  if (!(sales > 0) && raw?.side_sales_tip) {
    const m = String(raw.side_sales_tip).match(/(\d+(?:\.\d+)?)\s*(万)?/);
    if (m) sales = Number(m[1]) * (m[2] ? 10000 : 1);
  }
  const comments = Number(raw?.comment_count);
  const shopRate = Number(raw?.shop_info?.shop_rate?.[0]?.score);

  return {
    goodsId: input.goodsId ?? (raw?.item_id ? String(raw.item_id) : null),
    source: input.source || (raw?.source === "screenshot" ? "screenshot" : "jina"),
    title,
    sourceTitle: rawTitle || undefined,
    description,
    category,
    specs,
    options,
    price: minPrice,
    minPrice,
    maxPrice,
    variants,
    weightKg: weight.kg,
    weightSource: weight.source,
    composition: (() => { const v = String(ai?.material || ""); return CJK.test(v) || BANNED.test(v) ? "" : v.slice(0, 3000); })(),
    care: (() => { const v = String(ai?.care || ""); return CJK.test(v) || BANNED.test(v) ? "" : v.slice(0, 3000); })(),
    deliveryMinDays,
    deliveryMaxDays,
    deliveryNote,
    inStock,
    notes,
    images,
    metrics: {
      ...(sales > 0 ? { sales: Math.round(sales) } : {}),
      ...(comments > 0 ? { comments: Math.round(comments) } : {}),
      ...(shopRate > 0 ? { shopRate } : {}),
    },
    model: ai?.model,
    rates,
    priceBreakdown: base ? { goods: Math.round(base.yuan * rates.cny), fare: base.fare, cargo: base.cargo, margin: base.margin, price: base.price } : { goods: 0, cargo: 0, margin: 0, price: 0 },
  };
}

export function buildProductData(card: PddCard, photos: string[], active = false) {
  if (!card.price || card.price <= 0) throw new PddError("Не удалось определить цену. Пришлите скриншот с ценой или укажите её вручную.");
  const gallery = [...new Set(photos.filter(Boolean))].slice(0, 10);
  return {
    name: card.title.slice(0, 200),
    category: card.category.slice(0, 60),
    price: Math.min(100_000_000, Math.max(1, Math.round(card.price))),
    description: card.description.slice(0, 3000),
    active,
    in_stock: card.inStock,
    options: card.options,
    specs: card.specs.slice(0, 30),
    photo: gallery[0] ?? null,
    photos: gallery,
    composition: card.composition.slice(0, 3000),
    care: card.care.slice(0, 3000),
    delivery_min_days: card.deliveryMinDays,
    delivery_max_days: card.deliveryMaxDays,
    delivery_note: card.deliveryNote.slice(0, 500),
  };
}

const esc = (s: unknown) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export function renderPreview(card: PddCard, importId?: number) {
  const lines: string[] = [];
  lines.push(`<b>${esc(card.title)}</b>`);
  lines.push(`<i>${esc(card.category)}</i>`);
  if (card.sourceTitle && card.sourceTitle !== card.title && CJK.test(card.sourceTitle)) {
    lines.push(`<i>Оригинал: ${esc(card.sourceTitle.slice(0, 160))}</i>`);
  }
  if (card.description) lines.push("", esc(card.description));
  if (card.price) {
    const range = card.maxPrice > card.price ? `${fmtSum(card.price)} — ${fmtSum(card.maxPrice)}` : fmtSum(card.price);
    lines.push("", `💰 <b>${range} сум</b>`);
  }
  if (card.variants.length > 1) {
    lines.push("", `<b>Варианты</b> (${card.variants.length}):`);
    for (const v of card.variants.slice(0, 20)) {
      lines.push(`• ${esc(v.label)} — <b>${fmtSum(v.price)}</b>${v.available ? "" : " ❌ нет"}`);
    }
    if (card.variants.length > 20) lines.push(`…и ещё ${card.variants.length - 20}`);
  }
  if (card.specs.length) {
    lines.push("", "<b>Характеристики</b>");
    for (const sp of card.specs.slice(0, 12)) lines.push(`• ${esc(sp.name)}: ${esc(sp.value)}`);
  }
  if (card.notes.length) {
    lines.push("", "⚠️ <b>Проверить</b>");
    for (const n of card.notes) lines.push(`• ${esc(n)}`);
  }
  const metrics = [
    card.metrics.sales ? `продаж: ${fmtSum(card.metrics.sales)}` : "",
    card.metrics.comments ? `отзывов: ${fmtSum(card.metrics.comments)}` : "",
  ].filter(Boolean).join(" · ");
  lines.push("", "——————");
  lines.push(`Вес: <b>${card.weightKg} кг</b> (${card.weightSource === "manual" ? "задан вручную" : card.weightSource === "ai" ? "оценка ИИ" : "по категории"})`);
  if (card.priceBreakdown.price) {
    const fare = card.priceBreakdown.fare ? ` + доставка по Китаю ${fmtSum(card.priceBreakdown.fare)}` : "";
    lines.push(`Цена: ¥${card.variants.find(v => v.price === card.price)?.yuan ?? "?"} × ${fmtSum(card.rates.cny)} + наценка ${card.priceBreakdown.margin} + карго ${card.priceBreakdown.cargo}${fare}`);
  }
  lines.push(`Курс: ${esc(card.rates.source)}`);
  if (metrics) lines.push(`Источник: ${metrics}`);
  lines.push(`ID: <code>${esc(card.goodsId || (importId ? `s-${importId}` : "—"))}</code>`);
  if (card.model) lines.push(`AI: ${esc(card.model)}`);
  lines.push("", "📝 <b>Черновик.</b> Проверьте карточку и опубликуйте.");
  while (lines.length > 1 && lines.join("\n").length > 4000) lines.pop();
  let text = lines.join("\n");
  if (text.length > 4000) text = text.slice(0, 3990) + "…";
  return text;
}
