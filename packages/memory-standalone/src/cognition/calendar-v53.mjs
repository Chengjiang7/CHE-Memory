// Chinese civil lunar table, 2020–2035. Source: standard lunar bit table; CNY anchors cross-checked against HKO.
const _LUNAR_INFO = {
  2020: 0x07954, 2021: 0x06aa0, 2022: 0x0ad50, 2023: 0x05b52, 2024: 0x04b60,
  2025: 0x0a6e6, 2026: 0x0a4e0, 2027: 0x0d260, 2028: 0x0ea65, 2029: 0x0d530,
  2030: 0x05aa0, 2031: 0x076a3, 2032: 0x096d0, 2033: 0x04afb, 2034: 0x04ad0,
  2035: 0x0a4d0,
};
const _CNY_DATES = {
  2020: [2020, 1, 25], 2021: [2021, 2, 12], 2022: [2022, 2, 1], 2023: [2023, 1, 22],
  2024: [2024, 2, 10], 2025: [2025, 1, 29], 2026: [2026, 2, 17], 2027: [2027, 2, 6],
  2028: [2028, 1, 26], 2029: [2029, 2, 13], 2030: [2030, 2, 3], 2031: [2031, 1, 23],
  2032: [2032, 2, 11], 2033: [2033, 1, 31], 2034: [2034, 2, 19], 2035: [2035, 2, 8],
};
export function lunarToSolarUtc(lyear, lmonth, lday, isLeap = false) {
  const info = _LUNAR_INFO[lyear];
  const cny = _CNY_DATES[lyear];
  if (![lyear,lmonth,lday].every(Number.isInteger) || !info || !cny || lmonth < 1 || lmonth > 12 || lday < 1 || lday > 30) return null;
  const leap = info & 0xF;
  if (isLeap && leap !== lmonth) return null;
  if (lday > ((info & (isLeap ? 0x10000 : (0x10000 >> lmonth))) ? 30 : 29)) return null;
  let offset = 0;
  for (let m = 1; m < lmonth; m++) {
    offset += (info & (0x10000 >> m)) ? 30 : 29;
    if (leap === m) offset += (info & 0x10000) ? 30 : 29;
  }
  if (isLeap) offset += (info & (0x10000 >> lmonth)) ? 30 : 29;
  return new Date(Date.UTC(cny[0], cny[1] - 1, cny[2])+(offset+lday-1)*86400000);
}
export function solarToLunarUtc(value){
 const key=typeof value==='string'?value.slice(0,10):value instanceof Date&&Number.isFinite(value.getTime())?value.toISOString().slice(0,10):'';
 if(!/^\d{4}-\d{2}-\d{2}$/.test(key))return null;const ms=Date.parse(key+'T00:00:00Z');
 if(!Number.isFinite(ms)||new Date(ms).toISOString().slice(0,10)!==key)return null;
 for(const y of Object.keys(_LUNAR_INFO).map(Number).reverse()){
  const start=lunarToSolarUtc(y,1,1);if(ms<start.getTime())continue;
  let offset=(ms-start.getTime())/86400000;const info=_LUNAR_INFO[y];
  for(let m=1;m<=12;m++)for(const leap of (info&15)===m?[false,true]:[false]){
   const n=(info&(leap?0x10000:(0x10000>>m)))?30:29;
   if(offset<n)return {year:y,month:m,day:offset+1,leap};offset-=n;
  }return null;
 }return null;
}
export const lunarYearCodes=Object.freeze({..._LUNAR_INFO});
export const lunarNewYears=Object.freeze({..._CNY_DATES});
