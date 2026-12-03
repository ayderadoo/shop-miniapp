// Supabase-часть импорта Pinduoduo: настройки, ключи, черновики, фото, скриншоты.
// Логика карточки — в pdd.ts; здесь только БД/Storage/Telegram-сообщения.
import { sb } from "./common.ts";
import {
  DEFAULT_PDD_SETTINGS, GEMINI_MODELS, VISION_MODELS, PddError,
  aiCard, buildCard, buildProductData, currentRates, fetchPddItem, findPddRefs,
  readShots, renderPreview, shotToItem, type PddCard, type PddSettings,
} from "./pdd.ts";

export type PddImportRow = {
  id: number;
  goods_id: number | null;
  source: "tmapi" | "jina" | "screenshot";
  raw: any;
  ai: any;
  card: PddCard;
  weight_kg: number | null;
  weight_source: "ai" | "category" | "manual" | null;
  product_id: number | null;
  status: "draft" | "published" | "deleted" | "error";
  error: string | null;
  created_by: number | null;
  created_at: string;
  updated_at: string;
};

const log = (...a: unknown[]) => console.log("[pdd]", ...a);

function numOrNull(value: unknown, min: number, max: number) {
  const n = Number(value);
  return Number.isFinite(n) && n >= min && n <= max ? n : null;
}

export function normalizePddSettings(raw: any): PddSettings {
  const d = DEFAULT_PDD_SETTINGS;
  const models = (v: unknown, fallback: string[]) => Array.isArray(v)
    ? v.map(x => String(x).trim()).filter(Boolean).slice(0, 8)
    : fallback;
  return {
    rateCny: numOrNull(raw?.rateCny, 1, 1_000_000),
    rateUsd: numOrNull(raw?.rateUsd, 1, 1_000_000),
    markupPct: numOrNull(raw?.markupPct, 0, 1000) ?? d.markupPct,
    cargoUsdPerKg: numOrNull(raw?.cargoUsdPerKg, 0, 1000) ?? d.cargoUsdPerKg,
    roundTo: Math.round(numOrNull(raw?.roundTo, 1, 1_000_000) ?? d.roundTo),
    geminiModels: models(raw?.geminiModels, GEMINI_MODELS),
    visionModels: models(raw?.visionModels, VISION_MODELS),
  };
}

export async function getPddSettings(): Promise<PddSettings> {
  const { data, error } = await sb.from("pdd_settings").select("data").eq("id", 1).maybeSingle();
  if (error) {
    log("settings read failed", error.message);
    return normalizePddSettings({});
  }
  return normalizePddSettings(data?.data ?? {});
}

export async function savePddSettings(patch: Partial<PddSettings>): Promise<PddSettings> {
  const current = await getPddSettings();
  const next = normalizePddSettings({ ...current, ...patch });
  const { error } = await sb.from("pdd_settings").upsert({ id: 1, data: next }, { onConflict: "id" });
  if (error) throw new PddError("Не удалось сохранить настройки: " + error.message);
  return next;
}

export async function pddSecret(name: string): Promise<string> {
  const env = (globalThis as any).Deno?.env?.get?.(name);
  if (env) return String(env).trim();
  const { data, error } = await sb.from("pdd_secrets").select("value").eq("name", name).maybeSingle();
  if (error) {
    log("secret read failed", name, error.message);
    return "";
  }
  return String(data?.value || "").trim();
}

export async function pddGeminiKey() {
  return await pddSecret("GEMINI_API_KEY");
}

export async function pddTmapiKey() {
  return await pddSecret("TMAPI_KEY");
}

export function pddModels(settings: PddSettings, which: "gemini" | "vision") {
  return which === "gemini" ? settings.geminiModels || GEMINI_MODELS : settings.visionModels || VISION_MODELS;
}

function check<T>(res: { data: T; error: any }, what: string): T {
  if (res.error) {
    log(what, res.error.message);
    throw new PddError(`Ошибка базы данных: ${what}. Попробуйте ещё раз.`);
  }
  return res.data;
}

export async function getPddImportByGoodsId(goodsId: string | number | null | undefined): Promise<PddImportRow | null> {
  if (!goodsId) return null;
  const id = Number(goodsId);
  if (!Number.isSafeInteger(id) || id <= 0) return null;
  const { data, error } = await sb.from("pdd_imports").select("*").eq("goods_id", id).maybeSingle();
  if (error) {
    log("import lookup failed", error.message);
    return null;
  }
  return (data ?? null) as PddImportRow | null;
}

export async function getPddImport(id: number): Promise<PddImportRow | null> {
  const { data, error } = await sb.from("pdd_imports").select("*").eq("id", id).maybeSingle();
  if (error) {
    log("import read failed", error.message);
    return null;
  }
  return (data ?? null) as PddImportRow | null;
}

async function createImport(row: Record<string, unknown>): Promise<PddImportRow> {
  const data = check(await sb.from("pdd_imports").insert(row).select("*").single(), "create import");
  return data as PddImportRow;
}

async function updateImport(id: number, patch: Record<string, unknown>): Promise<PddImportRow> {
  const data = check(await sb.from("pdd_imports").update({ ...patch, updated_at: new Date().toISOString() }).eq("id", id).select("*").single(), "update import");
  return data as PddImportRow;
}

export async function getProduct(id: number) {
  const { data, error } = await sb.from("products").select("id,name,price,active,photo,photos,in_stock").eq("id", id).maybeSingle();
  if (error) throw new PddError("Не удалось прочитать товар: " + error.message);
  return data as any;
}

function productPublicPrefix() {
  return sb.storage.from("products").getPublicUrl("").data.publicUrl;
}

function imageExt(contentType: string, url: string) {
  const type = String(contentType || "").toLowerCase();
  if (type.includes("png")) return "png";
  if (type.includes("webp")) return "webp";
  return /\.png(\?|$)/i.test(url) ? "png" : "jpg";
}

const PDD_IMAGE_HOST = /(?:^|\.)(?:pddpic\.com|yangkeduo\.com|pinduoduo\.com|pinduoduo\.net)$/i;

function isAllowedImageUrl(raw: string, prefix: string) {
  if (raw.startsWith(prefix)) return true;
  try {
    const url = new URL(raw);
    return url.protocol === "https:" && !url.username && !url.password && PDD_IMAGE_HOST.test(url.hostname);
  } catch {
    return false;
  }
}

async function readLimited(res: Response, maxBytes: number): Promise<Uint8Array | null> {
  const length = Number(res.headers.get("content-length") || 0);
  if (length > maxBytes) return null;
  if (!res.body) {
    const bytes = new Uint8Array(await res.arrayBuffer());
    return bytes.length <= maxBytes ? bytes : null;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > maxBytes) { await reader.cancel(); return null; }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { out.set(chunk, offset); offset += chunk.length; }
  return out;
}

export async function uploadPddPhotos(urls: string[], max = 10): Promise<string[]> {
  const prefix = productPublicPrefix();
  const list = [...new Set(urls.filter(Boolean))].slice(0, max);
  const out = await Promise.all(list.map(async original => {
    if (original.startsWith(prefix)) return original;
    if (!isAllowedImageUrl(original, prefix)) return original;
    try {
      const res = await fetch(original, {
        headers: { "User-Agent": "Mozilla/5.0", Accept: "image/avif,image/webp,image/*,*/*;q=0.8", Referer: "https://mobile.yangkeduo.com/" },
        signal: AbortSignal.timeout(20000),
        redirect: "manual",
      });
      if (!res.ok) return original;
      const type = res.headers.get("content-type") || "";
      if (!/^image\//i.test(type) && !/\.(jpe?g|png|webp)(\?|$)/i.test(original)) return original;
      const length = Number(res.headers.get("content-length") || 0);
      if (length > 5 * 1024 * 1024) return original;
      const bytes = await readLimited(res, 5 * 1024 * 1024);
      if (!bytes || bytes.length < 1000) return original;
      const ext = imageExt(type, original);
      const path = `catalog/${crypto.randomUUID()}.${ext}`;
      const up = await sb.storage.from("products").upload(path, bytes, { contentType: `image/${ext === "jpg" ? "jpeg" : ext}` });
      if (up.error) return original;
      return sb.storage.from("products").getPublicUrl(path).data.publicUrl;
    } catch (e) {
      log("photo upload failed", original, String(e));
      return original;
    }
  }));
  return [...new Set(out)].slice(0, max);
}

export async function uploadScreenshotPhoto(bytes: Uint8Array): Promise<string | null> {
  if (!bytes.length) return null;
  const path = `catalog/${crypto.randomUUID()}.jpg`;
  const up = await sb.storage.from("products").upload(path, bytes, { contentType: "image/jpeg" });
  if (up.error) { log("screenshot upload failed", up.error.message); return null; }
  return sb.storage.from("products").getPublicUrl(path).data.publicUrl;
}

async function saveCatalogProduct(uid: number, productId: number | null, data: Record<string, unknown>) {
  const res = await sb.rpc("ramp_save_catalog_product", { p_uid: uid, p_id: productId, p_data: data });
  if (res.error?.code === "P0001") throw new PddError(res.error.message);
  if (res.error?.code === "23505") throw new PddError("Товар с таким артикулом уже есть.");
  if (res.error) {
    log("save product failed", res.error.message);
    throw new PddError("Не удалось сохранить товар. Попробуйте ещё раз.");
  }
  return res.data as any;
}

export type ParsedPdd = {
  goodsId: string | null;
  source: "tmapi" | "jina" | "screenshot";
  raw: any;
  ai: any;
  card: PddCard;
  settings: PddSettings;
  rates: { cny: number; usd: number; source: string };
  shotBytes?: Uint8Array[];
};

async function fetchItemSafe(ref: { url?: string; goodsId?: string }) {
  const tmapiKey = await pddTmapiKey();
  try {
    return await fetchPddItem(ref, { tmapiKey });
  } catch (e) {
    if (!tmapiKey) throw e;
    log("TMAPI failed, fallback to Jina", String(e));
    return await fetchPddItem(ref, {});
  }
}

export async function pddParseUrl(url: string, opts: { manualWeight?: number | null } = {}): Promise<ParsedPdd> {
  const ref = findPddRefs(url)[0];
  if (!ref) throw new PddError("Нужна ссылка Pinduoduo.");
  const settings = await getPddSettings();
  const geminiKey = await pddGeminiKey();
  const item = await fetchItemSafe(ref);
  let ai: any = null;
  if (geminiKey) {
    ai = await aiCard(item.raw, geminiKey, pddModels(settings, "gemini"), fetch, log);
  }
  const rates = await currentRates(settings);
  const card = buildCard({
    raw: item.raw, ai, settings, rates,
    goodsId: item.goodsId, source: item.source, manualWeight: opts.manualWeight ?? null,
  });
  return { goodsId: item.goodsId, source: item.source, raw: item.raw, ai, card, settings, rates };
}

export async function pddParseShots(images: { mime: string; data: string; bytes?: Uint8Array }[], captions: string[] = []): Promise<ParsedPdd> {
  const settings = await getPddSettings();
  const geminiKey = await pddGeminiKey();
  const vision = await readShots(images, geminiKey, pddModels(settings, "vision"), fetch, log);
  if (!vision) throw new PddError("Не удалось прочитать скриншоты. Проверьте, что видны название и цена, и пришлите ещё раз.");
  const item = shotToItem(vision) as { raw: any; ai: any };
  let goodsId: string | null = null;
  const ref = findPddRefs(captions.join(" "))[0];
  if (ref) {
    try {
      const linked = await fetchItemSafe(ref);
      goodsId = linked.goodsId;
      // Фото берём из ссылки, если они есть: скриншот с интерфейсом плох как обложка.
      item.raw.main_imgs = linked.raw?.main_imgs || linked.raw?.images || [];
      item.raw.item_id = linked.goodsId;
      if (!item.raw.title && linked.raw?.title) item.raw.title = linked.raw.title;
    } catch (e) {
      log("caption link failed", String(e));
    }
  }
  const rates = await currentRates(settings);
  const card = buildCard({
    raw: item.raw, ai: { ...item.ai, model: vision.model }, settings, rates,
    goodsId, source: "screenshot",
  });
  return {
    goodsId, source: "screenshot", raw: item.raw, ai: { ...item.ai, model: vision.model },
    card, settings, rates, shotBytes: images.map(i => i.bytes).filter((b): b is Uint8Array => !!b),
  };
}

export async function pddCreateDraft(uid: number, parsed: ParsedPdd) {
  const existing = await getPddImportByGoodsId(parsed.goodsId);
  if (existing?.product_id && existing.status !== "deleted") {
    const product = await getProduct(existing.product_id);
    if (product) return { existing: true as const, import: existing, product, card: existing.card || parsed.card };
  }

  // Проверяем цену и обязательные поля до загрузки фото, чтобы не оставить мусор в Storage.
  buildProductData(parsed.card, [], false);
  let photos = await uploadPddPhotos(parsed.card.images, 10);
  if (!photos.length && parsed.shotBytes?.length) {
    const shot = await uploadScreenshotPhoto(parsed.shotBytes[0]);
    if (shot) {
      photos = [shot];
      parsed.card.images = [shot];
      parsed.card.notes = [...parsed.card.notes, "Обложка со скриншота — замените на чистое фото товара."].slice(0, 4);
    }
  }
  const data = buildProductData(parsed.card, photos, false);
  const product = await saveCatalogProduct(uid, null, data);
  const payload = {
    goods_id: parsed.goodsId ? Number(parsed.goodsId) : null,
    source: parsed.source,
    raw: parsed.raw,
    ai: parsed.ai,
    card: parsed.card,
    weight_kg: Math.max(0.01, parsed.card.weightKg),
    weight_source: parsed.card.weightSource,
    product_id: product.id,
    status: "draft",
    error: null,
  };
  let row: PddImportRow;
  try {
    row = existing
      ? await updateImport(existing.id, payload)
      : await createImport({ ...payload, created_by: uid });
  } catch (e) {
    // Не оставляем скрытый товар-сироту, если запись импорта не сохранилась.
    await sb.from("products").delete().eq("id", product.id);
    throw e;
  }
  return { existing: false as const, import: row, product, card: parsed.card };
}

export async function pddRecalc(row: PddImportRow, manualWeight?: number | null, uid?: number) {
  if (!row.product_id) throw new PddError("У черновика нет товара.");
  const product = await getProduct(row.product_id);
  if (!product) throw new PddError("Товар черновика не найден.");
  const settings = await getPddSettings();
  const rates = await currentRates(settings);
  const preservedManual = row.weight_source === "manual" ? row.weight_kg : null;
  const card = buildCard({
    raw: row.raw, ai: row.ai, settings, rates,
    goodsId: row.goods_id ? String(row.goods_id) : null,
    source: row.source,
    manualWeight: manualWeight ?? preservedManual,
  });
  if (!card.price) throw new PddError("Не удалось пересчитать цену — проверьте вес и цену в карточке.");
  // Не перезаписываем ручные правки названия/описания/характеристик из админки.
  const saved = await sb.from("products").update({
    price: card.price,
    options: card.options,
    in_stock: card.inStock,
  }).eq("id", row.product_id).select("id").maybeSingle();
  if (saved.error || !saved.data) throw new PddError("Не удалось обновить товар.");
  const updated = await updateImport(row.id, {
    card, weight_kg: Math.max(0.01, card.weightKg), weight_source: card.weightSource,
  });
  return { import: updated, product: await getProduct(row.product_id), card };
}

async function setProductActive(id: number, active: boolean, what: string) {
  const res = await sb.from("products").update({ active }).eq("id", id).select("id").maybeSingle();
  if (res.error || !res.data) throw new PddError(`${what}: товар не найден.`);
}

export async function pddPublish(row: PddImportRow) {
  if (!row.product_id) throw new PddError("У черновика нет товара.");
  await setProductActive(row.product_id, true, "Опубликовать");
  const updated = await updateImport(row.id, { status: "published" });
  return { import: updated, product: await getProduct(row.product_id) };
}

export async function pddHide(row: PddImportRow) {
  if (row.product_id) await setProductActive(row.product_id, false, "Скрыть");
  const updated = await updateImport(row.id, { status: "deleted" });
  return { import: updated };
}

export async function pddRestore(row: PddImportRow) {
  if (row.product_id) await setProductActive(row.product_id, false, "Вернуть черновик");
  const updated = await updateImport(row.id, { status: "draft" });
  return { import: updated, product: row.product_id ? await getProduct(row.product_id) : null };
}

export async function addPddShot(chatId: number, messageId: number, mediaGroupId: string | null, fileId: string, caption: string) {
  const { error } = await sb.from("pdd_shots").upsert(
    { chat_id: chatId, message_id: messageId, media_group_id: mediaGroupId, file_id: fileId, caption },
    { onConflict: "chat_id,message_id", ignoreDuplicates: true },
  );
  if (error) throw new PddError("Не удалось сохранить скриншот: " + error.message);
}

export async function takePddShots(chatId: number, messageId: number, mediaGroupId?: string | null) {
  const since = new Date(Date.now() - 10 * 60_000).toISOString();
  let query = sb.from("pdd_shots")
    .select("id,message_id,file_id,caption")
    .eq("chat_id", chatId).eq("processed", false).gte("created_at", since);
  // Не смешиваем старые неудачные скриншоты и разные альбомы.
  if (mediaGroupId) query = query.eq("media_group_id", mediaGroupId);
  else query = query.eq("message_id", messageId);
  const { data, error } = await query.order("message_id", { ascending: true });
  if (error) { log("shots read failed", error.message); return null; }
  if (!data?.length || data.at(-1)?.message_id !== messageId) return null;
  const ids = data.map(r => r.id);
  const { data: taken, error: takeError } = await sb.from("pdd_shots")
    .update({ processed: true }).in("id", ids).eq("processed", false)
    .select("chat_id,message_id,file_id,caption");
  if (takeError) { log("shots take failed", takeError.message); return null; }
  return taken?.length ? taken.sort((a, b) => a.message_id - b.message_id) : null;
}

export async function linkPddPreview(chatId: number, messageId: number, importId: number) {
  const { error } = await sb.from("admin_messages").upsert(
    { chat_id: chatId, message_id: messageId, kind: "pdd", ref_id: importId },
    { onConflict: "chat_id,message_id" },
  );
  if (error) log("preview link failed", error.message);
}

export async function getPddImportByMessage(chatId: number, messageId: number) {
  const { data, error } = await sb.from("admin_messages").select("kind,ref_id").eq("chat_id", chatId).eq("message_id", messageId).maybeSingle();
  if (error || data?.kind !== "pdd") return null;
  return await getPddImport(Number(data.ref_id));
}

export async function pddSettingsText() {
  const s = await getPddSettings();
  let rates = "";
  try {
    const r = await currentRates(s);
    rates = `¥1 = ${r.cny.toFixed(2)} сум, $1 = ${r.usd.toFixed(2)} сум (${r.source})`;
  } catch (e) {
    rates = String(e);
  }
  return `<b>Импорт Pinduoduo</b>
Курс: ${rates}
Наценка: ${s.markupPct}%
Карго: $${s.cargoUsdPerKg} за кг
Округление: до ${s.roundTo} сум

Формула: ¥ × курс × (1 + наценка) + вес × карго × курс $
Ключ Gemini: ${(await pddGeminiKey()) ? "есть" : "нет"}
Ключ TMAPI: ${(await pddTmapiKey()) ? "есть" : "нет (ссылка читается через Jina, без SKU)"}

Команды: /pdd, /rate 1800, /rate auto, /usd 12700, /markup 30, /cargo 9, /round 1000
Пришлите ссылку или 2–3 скриншота товара.`;
}

export { renderPreview };
