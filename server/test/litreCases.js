// Plan step B4: the table of size / unit texts the litre rule is checked on, in JS (productLiters.test.js) and in SQL
// (integration/productLitersSql.test.js, the functions of migration 255): the same inputs must give the same litres in both.
// [text, litres a unit text says, litres of an ERP line with that size text]
export const LITRE_CASES = [
  ["4L", 4, 4],
  ["4 L", 4, 4],
  ["0,5L", 0.5, 0.5],
  ["208 l", 208, 208],
  ["1 լ", 1, 1],
  ["1 Լ", 1, 1],
  ["12 pcs", 0, 0],
  ["5 kg", 0, 0],
  ["4x1L", 4, 4],
  ["12 × 0,5 L", 6, 6],
  ["500 ml", 0.5, 0.5],
  ["1 liter", 1, 1],
  ["4 Լիտր", 4, 4],
  ["3 л", 3, 3],
  ["5 lb", 0, 0],
  ["4", 0, 4],
  ["0,5", 0, 0.5],
  ["208", 0, 208],
  // a non-breaking space (U+00A0, U+202F) is a space on both sides (JavaScript's \s matches it, Postgres's does not)
  ["4\u00a0L", 4, 4],
  ["4\u00a0x\u00a01L", 4, 4],
  ["1,5\u00a0л", 1.5, 1.5],
  ["4\u00a0", 0, 4],
  ["0,5\u202fL", 0.5, 0.5],
  ["", 0, 0],
  [null, 0, 0],
];
