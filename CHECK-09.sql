-- MP API Server 0.9. Проверка, только чтение. В pgAdmin выделяйте один блок целиком и нажимайте F5.
-- 1. История. При замене книги прежняя версия сохраняется, active=false.
SELECT id, kind, scope, filename, active, received_at AT TIME ZONE 'Europe/Moscow' AS loaded_msk,
       summary->>'items' AS products, summary->>'rows' AS marks_or_prices,
       summary->>'unknown' AS ambiguous, summary->>'violations' AS below_rrp
FROM mp.market_files ORDER BY id DESC;

-- 2. Активные версии отчётов. offer_count включает только положительные цены.
SELECT platform, min(day), max(day), count(DISTINCT file_id) reports,
       count(*) offer_count, count(*) FILTER(WHERE violation) below_rrp
FROM mp.priceva_current GROUP BY platform ORDER BY platform;

-- 3. Дни акции на WB. При наложении акций один товар попадает в день один раз.
SELECT day,count(*) skus, bool_or(transition) transition,
       count(*) FILTER(WHERE 'ОСГ'=ANY(kinds)) osg,
       count(*) FILTER(WHERE 'Хаммер'=ANY(kinds)) hammer
FROM mp.promo_days
WHERE platform='WB' AND day BETWEEN '2026-12-24' AND '2027-01-15'
GROUP BY day ORDER BY day;

-- 4. Требуют ручной проверки. См. лист и номер строки исходной книги.
SELECT sheet,line,sku,label,starts,ends,platform,kind,buyer_min,market_min
FROM mp.promo_current WHERE uncertain OR buyer_min IS NULL OR market_min IS NULL
ORDER BY starts DESC,line;

-- 5. Сверка продаж после сопоставления. Оба расхождения должны быть равны нулю.
WITH source AS (
 SELECT sum((metrics->>'orderCount')::numeric) orders,
        sum((metrics->>'orderSum')::numeric) amount FROM mp.funnel_current
), joined AS (
 SELECT sum(orders) orders, sum(order_sum) amount FROM mp.wb_market_days
)
SELECT source.orders AS original_orders,joined.orders AS matched_orders,
       source.orders-joined.orders AS difference_orders,source.amount-joined.amount AS difference_rub
FROM source,joined;

-- 6. Пример сопоставления по артикулу. NULL в полях мониторинга означает отсутствие наблюдения.
SELECT day,sku,orders,buyouts,kinds,transition,buyer_min,market_min,
       sellers,min_price,below_rrp,sellers_below,max_discount_pct
FROM mp.wb_market_days WHERE sku='5658120' ORDER BY day DESC;
