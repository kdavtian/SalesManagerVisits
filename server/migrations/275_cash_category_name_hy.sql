-- Armenian names of the Cashflow categories (owner, 2026-12-27: "Why categories in english?"). `name` stays the key and the English name: the
-- Excel, the payment and payroll rules and the purchase link read it. name_hy is only what an Armenian screen shows; empty = the name itself.
ALTER TABLE cash_categories ADD COLUMN IF NOT EXISTS name_hy text;

UPDATE cash_categories c SET name_hy = v.hy
FROM (VALUES
  ('customer payments', 'Հաճախորդների վճարումներ'), ('other income', 'Այլ մուտքեր'), ('goods & import', 'Ապրանք և ներմուծում'),
  ('taxes', 'Հարկեր'), ('payroll', 'Աշխատակիցների վճարումներ'), ('running costs', 'Ընթացիկ ծախսեր'), ('equipment', 'Սարքավորումներ'),
  ('loans & interest', 'Վարկեր և տոկոսներ'), ('owner', 'Սեփականատեր'), ('transfers between accounts', 'Փոխանցումներ հաշիվների միջև'),
  ('oil order', 'Պատվերի վճարում'), ('purchase', 'Ապրանքի գնում'), ('customs', 'Մաքսային վճարներ'), ('tax', 'Հարկ'),
  ('transportation', 'Բեռնափոխադրում'), ('salary', 'Աշխատավարձ'), ('office', 'Գրասենյակ'), ('fuel', 'Վառելիք'),
  ('maintenance', 'Սպասարկում և վերանորոգում'), ('marketing', 'Մարքեթինգ'), ('other', 'Այլ'), ('ppe', 'Հիմնական միջոցներ'),
  ('loan', 'Վարկ'), ('interest', 'Տոկոս'), ('divident', 'Շահաբաժին'), ('personal', 'Անձնական'), ('armen loans', 'Արմենի փոխառություններ'),
  ('investment', 'Ներդրում'), ('to bank', 'Կանխիկի մուտք բանկ'), ('exchange', 'Արժույթի փոխանակում'), ('transfer', 'Փոխանցում'),
  ('balance', 'Մնացորդի փոխանցում'), ('credit line', 'Վարկային գիծ'), ('poxarutyun', 'Փոխառություն'), ('veradarcvox', 'Վերադարձվող գումար')
) AS v(key, hy)
WHERE lower(c.name) = v.key AND c.name_hy IS NULL;
