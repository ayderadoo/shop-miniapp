import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  DEFAULT_PDD_SETTINGS, PddError, aiCard, buildCard, buildOptions, buildProductData,
  fetchJinaItem, findPddRefs, parseSkus, priceUzs, readShots, renderPreview, resolveGoodsId, weightOf,
} from '../supabase/functions/_shared/pdd.ts';

const item = JSON.parse(readFileSync(new URL('./fixtures/tmapi_pdd_item.json', import.meta.url))).data;
const rates = { cny: 1780, usd: 12000, source: 'тест' };
const settings = { ...DEFAULT_PDD_SETTINGS, markupPct: 30, cargoUsdPerKg: 7, roundTo: 1000 };
const ai = {
  title: 'Рубанок электрический',
  description: 'Компактный рубанок для дома и мастерской. Помогает быстро обработать дерево, удобно лежит в руке.',
  category: 'Инструменты',
  specs: [{ name: 'Мощность', value: '600 Вт' }, { name: 'Материал', value: 'алюминий' }],
  dims: [{ cn: '型号', ru: 'Модель' }, { cn: '套餐', ru: 'Комплект' }],
  values: [
    { cn: '【日本质造】经济款（镜面底板）', ru: 'Эконом' },
    { cn: '礼包 一', ru: 'Набор 1' },
  ],
  material: 'алюминий',
  dimensions: '25 × 15 см',
  capacity: '',
  package: '1 рубанок',
  care: 'Протирать сухой тканью',
  weight_kg: 2,
  notes: ['Маломерят размеры'],
  model: 'test-model',
};

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

test('share text: находит ссылки PDD, короткие ссылки и голый goods_id; чужие сайты игнорирует', () => {
  assert.deepEqual(
    findPddRefs('Смотри https://mobile.yangkeduo.com/goods2.html?ps=abc и https://example.com/x?goods_id=1 и https://mobile.yangkeduo.com/goods.html?goods_id=1011098534168&x=1'),
    [{ url: 'https://mobile.yangkeduo.com/goods2.html?ps=abc' }, { goodsId: '1011098534168', url: 'https://mobile.yangkeduo.com/goods.html?goods_id=1011098534168&x=1' }],
  );
  assert.deepEqual(findPddRefs(' 971047862955 '), [{ goodsId: '971047862955' }]);
  assert.deepEqual(findPddRefs('привет'), []);
});

test('короткая ссылка ?ps= распаковывается по 307; экран входа не пропускаем', async () => {
  const f = async (_url, init) => {
    assert.equal(init.redirect, 'manual');
    return new Response('', { status: 307, headers: { location: 'https://mobile.yangkeduo.com/goods2.html?refer_share_id=x&goods_id=1011098534168&_oak=1' } });
  };
  assert.equal(await resolveGoodsId('https://mobile.yangkeduo.com/goods2.html?ps=abc', f), '1011098534168');
  await assert.rejects(
    resolveGoodsId('https://mobile.yangkeduo.com/goods.html?ps=x', async () => new Response('安全验证 captcha')),
    PddError,
  );
});

test('Jina: разбирает название, минимальную цену и фото; капчу не пропускает', async () => {
  const f = async (url, init) => {
    assert.match(url, /^https:\/\/r\.jina\.ai\//);
    assert.equal(init.headers.Accept, 'text/plain');
    return new Response('# Куртка зимняя\n\n¥ 69,5\n¥ 129\n![фото](https://img.pddpic.com/a.jpeg)\n<img src="https://img.pddpic.com/b.webp">', { status: 200 });
  };
  const d = await fetchJinaItem('https://mobile.yangkeduo.com/goods.html?goods_id=1', f);
  assert.equal(d.title, 'Куртка зимняя');
  assert.equal(d.price, 69.5);
  assert.deepEqual(d.images, ['https://img.pddpic.com/a.jpeg', 'https://img.pddpic.com/b.webp']);
  await assert.rejects(fetchJinaItem('https://mobile.yangkeduo.com/goods.html?goods_id=1', async () => new Response('Warning: This page maybe requiring CAPTCHA')), PddError);
});

test('цена: товар + наценка только на товар + карго по весу, округление вверх', () => {
  const r = priceUzs(100, 1, rates, settings);
  assert.deepEqual(r, { cost: 262000, cargo: 84000, fare: 0, margin: 53400, price: 316000 });
  const zero = priceUzs(0, 0, rates, settings);
  assert.equal(zero.price, 0);
});

test('вес: 0.04 кг не превращается в ноль; ручной вес важнее', () => {
  assert.equal(weightOf({}, { weight_kg: 0.04 }, 'Одежда').kg, 0.04);
  assert.equal(weightOf({}, { weight_kg: 0.04 }, 'Одежда', 1.2).kg, 1.2);
  assert.equal(weightOf({}, {}, 'Одежда').source, 'category');
});

test('цена: платная доставка по Китаю входит в стоимость', () => {
  const without = priceUzs(100, 1, rates, settings, 0);
  const withFare = priceUzs(100, 1, rates, settings, 10);
  assert.equal(withFare.fare, 17800);
  assert.ok(withFare.price > without.price);
});

test('SKU: измерения и цены из TMAPI', () => {
  const { dims, skus } = parseSkus(item);
  assert.deepEqual(dims, ['型号', '套餐']);
  assert.equal(skus.length, 6);
  assert.equal(skus[0].yuan, 211.5);
});

test('карточка: варианты, цена, характеристики, вес и метрики без рекламы магазина', () => {
  const card = buildCard({ raw: item, ai, settings, rates, goodsId: String(item.item_id), source: 'tmapi' });
  assert.equal(card.title, 'Рубанок электрический');
  assert.equal(card.category, 'Инструменты');
  assert.equal(card.weightKg, 2);
  assert.equal(card.weightSource, 'ai');
  assert.equal(card.options.length, 1);
  assert.equal(card.options[0].name, 'Вариант');
  assert.equal(card.options[0].values.length, 6);
  assert.equal(card.variants.length, 6);
  assert.ok(card.price > 0);
  assert.ok(card.maxPrice >= card.price);
  assert.ok(card.specs.some(s => s.name === 'Мощность' && s.value === '600 Вт'));
  assert.ok(card.images.length > 0);
  assert.equal(card.metrics.sales, 3035);
  assert.equal(card.metrics.comments, 1192);
  const preview = renderPreview(card);
  assert.match(preview, /Рубанок электрический/);
  assert.match(preview, /Вариант/);
  const withoutOriginal = preview.split('\n').filter(line => !line.startsWith('<i>Оригинал:')).join('\n');
  assert.doesNotMatch(withoutOriginal, /质造|Pinduoduo|Пиндодо/);
});

test('карточка: без AI показывает оригинальное название для проверки, но не кладёт его в имя по умолчанию', () => {
  const card = buildCard({ raw: item, ai: null, settings, rates, goodsId: String(item.item_id), source: 'tmapi' });
  assert.equal(card.title, 'Товар');
  assert.match(card.sourceTitle || '', /日本质造/);
  assert.match(renderPreview(card), /Оригинал:/);
});

test('карточка: китайское название от ИИ не попадает в публичное имя', () => {
  const card = buildCard({ raw: item, ai: { ...ai, title: '电刨' }, settings, rates, source: 'tmapi' });
  assert.equal(card.title, 'Товар');
  assert.equal(card.sourceTitle, item.title);
});

test('карточка: запрещённые слова из названия и описания вычищаются', () => {
  const card = buildCard({
    raw: item,
    ai: { ...ai, title: 'Китайский оригинал Pinduoduo', description: 'Новинка из Китая. Удобный рубанок. Заказ с Pinduoduo.' },
    settings, rates, source: 'tmapi',
  });
  assert.equal(card.title, 'Товар');
  assert.doesNotMatch(card.description, /Кита|Pinduoduo|Новинка/);
});

test('черновик товара: active=false, варианты и фото сохраняются', () => {
  const card = buildCard({ raw: item, ai, settings, rates, source: 'tmapi' });
  const data = buildProductData(card, card.images, false);
  assert.equal(data.active, false);
  assert.equal(data.name, card.title);
  assert.equal(data.price, card.price);
  assert.equal(data.options.length, 1);
  assert.ok(data.photos.length > 0);
  assert.equal(data.photo, data.photos[0]);
  assert.equal(data.delivery_min_days, 6);
  assert.equal(data.delivery_max_days, 8);
});

test('черновик без цены не создаётся', () => {
  const card = buildCard({ raw: { ...item, skus: [], price: 0, price_info: {} }, ai, settings, rates, source: 'jina' });
  assert.throws(() => buildProductData(card, [], false), /цену/);
});

test('варианты с одинаковыми подписями не дублируются', () => {
  const priced = [
    { values: ['Красный'], yuan: 10, stock: 1, available: true, price: 1000, label: 'Красный' },
    { values: ['Красный'], yuan: 12, stock: 1, available: true, price: 1200, label: 'Красный' },
    { values: ['Синий'], yuan: 15, stock: 1, available: true, price: 1500, label: 'Синий' },
  ];
  const options = buildOptions(priced, ['Цвет']);
  assert.equal(options.length, 1);
  assert.equal(options[0].values.length, 2);
  assert.deepEqual(options[0].values.map(v => v.label), ['Красный', 'Синий']);
});

test('Gemini: принимает структурированный ответ и не падает на мусоре', async () => {
  const ok = async () => json({ candidates: [{ content: { parts: [{ text: JSON.stringify(ai) }] } }] });
  const card = await aiCard(item, 'key', ['test-model'], ok);
  assert.equal(card.title, 'Рубанок электрический');
  assert.equal(card.model, 'test-model');
  const bad = await aiCard(item, 'key', ['test-model'], async () => json({ error: { message: 'quota' } }, 429));
  assert.equal(bad, null);
});

test('Gemini vision: скриншоты превращаются в SKU и карточку', async () => {
  const shot = {
    title_cn: '男士运动鞋', title: 'Кроссовки мужские', description: 'Лёгкие кроссовки для города.',
    category: 'Обувь', specs: [{ name: 'Подошва', value: 'ЭВА' }], variant_dim: 'Цвет',
    variants: [{ name: 'Чёрный', yuan: 39.9, available: true }, { name: 'Хаки', yuan: 45.9, available: false }],
    options: [{ name: 'Размер', values: ['39', '40'] }], china_shipping_yuan: 0,
    material: 'Сетка', dimensions: '', capacity: '', package: '1 пара', care: '', weight_kg: 0.8,
    notes: ['Маломерят'], missing: '',
  };
  const f = async () => json({ candidates: [{ content: { parts: [{ text: JSON.stringify(shot) }] } }] });
  const res = await readShots([{ mime: 'image/jpeg', data: 'AAA' }], 'key', ['test-model'], f);
  assert.equal(res.ai.title, 'Кроссовки мужские');
  assert.equal(res.raw.skus.length, 2);
  const card = buildCard({ raw: res.raw, ai: { ...res.ai, model: res.model }, settings, rates, source: 'screenshot' });
  assert.equal(card.category, 'Обувь');
  assert.equal(card.variants.length, 2);
  assert.equal(card.options.length, 1);
  assert.equal(card.options[0].name, 'Размер');
  assert.deepEqual(card.options[0].values.map(v => v.label), ['39', '40']);
});
