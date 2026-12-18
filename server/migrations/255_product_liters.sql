-- Litres from one rule everywhere (owner, 2026-12-18; docs/data-simplification-plan.md step B4). The SQL readers (sales, KPI, the
-- litres report, the pivot, app orders' litres, Ask KAD, Vaghinak) each carried their own regular expression over a size or unit text,
-- and they disagreed: "4 L" and "0,5L" counted 0 in some, "12 pcs" counted 12 L and "4x1L" 41 L in others. These three functions are
-- the phone app's rule (client/public/js/shared/liters.js litersOfUnit / productLiters / lineLiters, re-exported by costModel.js), and a parity test
-- (server/test/integration/productLitersSql.test.js) keeps them equal on the same table of inputs. Additive only: nothing is stored.
--
-- unit_liters(unit)               the litres a unit text says: a number FOLLOWED BY a litre marker (L, l, ltr, litre(s), liter(s),
--                                 Armenian լ / լիտր, Russian л; ml / մլ / мл are thousandths); "4x1L" = 4; "12 pcs", "5 kg" = 0.
-- product_liters(size_l, unit)    a product: its own size field when positive, else unit_liters(unit). 0 = a product without litres.
-- line_liters(size_text)          an ERP order line's own size text (the Excel's "Size, L" column): a plain number is litres
--                                 ("4", "0,5"), anything else is read by unit_liters.
-- A non-breaking space (U+00A0, U+202F) counts as a space on both sides. Upper-case Armenian / Cyrillic letters are listed by hand (the database's 'i' flag folds ASCII only under the C collation).
CREATE OR REPLACE FUNCTION unit_liters(p_unit TEXT) RETURNS NUMERIC
LANGUAGE plpgsql IMMUTABLE PARALLEL SAFE AS $$
DECLARE
  m TEXT[];
  n NUMERIC;
BEGIN
  IF p_unit IS NULL THEN
    RETURN 0;
  END IF;
  -- a non-breaking space (U+00A0, U+202F, common in Excel and Word texts) is a space: JavaScript's \s matches it, Postgres's does not
  m := regexp_match(
    translate(p_unit, chr(160) || chr(8239), '  '),
    '(?:(\d+)\s*[xX×*хХ]\s*)?(\d+(?:[.,]\d+)?)\s*(ml|[մՄ][լԼ]|[мМ][лЛ]|lit(?:re|er)s?|ltr|l|[լԼ][իԻ][տՏ][րՐ]|[լԼ]|[лЛ])(?![a-zA-Z\u0400-\u04ff\u0531-\u058f])',
    'i'
  );
  IF m IS NULL THEN
    RETURN 0;
  END IF;
  n := replace(m[2], ',', '.')::numeric * COALESCE(m[1]::numeric, 1);
  IF n IS NULL OR n <= 0 THEN
    RETURN 0;
  END IF;
  IF m[3] ~* '^(ml|[մՄ][լԼ]|[мМ][лЛ])$' THEN
    RETURN n / 1000;
  END IF;
  RETURN n;
END;
$$;

-- The two everyday shapes ("4", "4L", "0,5 l") are read inline (an SQL function Postgres inlines into the query: a report over a year of
-- order lines must not pay a PL/pgSQL call per line); only other texts ("4x1L", "500 ml", "1 լ", "12 pcs") go through unit_liters.
CREATE OR REPLACE FUNCTION product_liters(p_size_l NUMERIC, p_unit TEXT) RETURNS NUMERIC
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT CASE
           WHEN p_size_l > 0 THEN p_size_l
           WHEN translate(p_unit, chr(160) || chr(8239), '  ') ~ '^\s*\d+([.,]\d+)?\s*[lL]\s*$'
             THEN replace(regexp_replace(translate(p_unit, chr(160) || chr(8239), '  '), '[\slL]', '', 'g'), ',', '.')::numeric
           ELSE unit_liters(p_unit)
         END
$$;

CREATE OR REPLACE FUNCTION line_liters(p_size TEXT) RETURNS NUMERIC
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT CASE
           WHEN translate(p_size, chr(160) || chr(8239), '  ') ~ '^\s*\d+([.,]\d+)?\s*$'
             THEN replace(regexp_replace(translate(p_size, chr(160) || chr(8239), '  '), '\s', '', 'g'), ',', '.')::numeric
           WHEN translate(p_size, chr(160) || chr(8239), '  ') ~ '^\s*\d+([.,]\d+)?\s*[lL]\s*$'
             THEN replace(regexp_replace(translate(p_size, chr(160) || chr(8239), '  '), '[\slL]', '', 'g'), ',', '.')::numeric
           ELSE unit_liters(p_size)
         END
$$;
