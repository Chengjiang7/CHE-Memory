// [V6 ARCH-NOTE] 功能注册表的解析、规则和预设来源。与 JSON 及 Python feature_registry 联动，改配置须验证跨语言语义。
// 当前存在遗留配置映射和不同入口默认值；不要为中间版本继续增设迁移。显式研究消融与正式必需约束应分开。
// Unified feature registry (F1 / FD2): one switch table for the product and the bench.
//
// The rules live in feature-registry.json next to this file; this module is a small table-driven engine with no
// per-key code, so the Python side (bench22_adapter/config_v54.py) can implement the same engine over the same JSON.
// Shared parity cases: test/fixtures/feature-registry-parity.json (input -> resolved + digest, or error ids).
//
//   resolveFeatures({preset, overrides, legacyBenchFlags, profile}, {registry}?) -> frozen {key: value} (every key)
//   explainFeatures(...)  -> {features, digest, preset, sources: {key: default|preset|legacy|profile|override}}
//   featureDigest(resolved) -> sha256 hex of the canonical JSON (sorted keys, no whitespace)
//   describeFeatures()    -> rows for the CLI / README
//   parseOverrides(text)  -> {key: rawValue} from JSON or "k=v,k=v"
//
// Resolution order: defaults < preset < legacy mapping < profile.features < overrides.
//   preset: the `preset` argument, else profile.features.preset, else registry.defaultPreset.
//   legacy: legacyBenchFlags (the bench CHE_MEMORY_V52_FEATURES flags; null/undefined = not given).
//           Legacy mode (no `preset` argument): legacy.bench[flag].on applies when the flag is present and .off
//           when it is absent. With an explicit `preset` the flags never override: a present flag whose .on map
//           contradicts the preset is a legacy_conflict error, an agreeing one is a no-op, absent flags mean nothing.
//           Profile paths in legacy.profile (e.g. semanticLedger.enabled) apply the entry for String(value).
//   profile.features: {preset?, overrides?} (any other key is an error).
// Values may be given as strings ("true", "3", "broad") and are coerced by the key's type.
// Validation reports EVERY violated rule at once (FeatureError.violations / .ids), never only the first:
//   unknown_key, unknown_preset, profile_shape, type, range, enum, requires, conflicts, legacy_conflict.
// A requires/conflicts rule is checked when its key is active: boolean true, integer > 0, enum value other than
// "off". legacy_conflict: a legacy profile path and an explicit override set its primary key to different values.
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';

const REGISTRY_URL = new URL('./feature-registry.json', import.meta.url);
export const FEATURE_REGISTRY_BYTES = readFileSync(REGISTRY_URL);
const deepFreeze = o => { if (o && typeof o === 'object' && !Object.isFrozen(o)) { for (const v of Object.values(o)) deepFreeze(v); Object.freeze(o); } return o; };
const own = (o, k) => !!o && typeof o === 'object' && Object.prototype.hasOwnProperty.call(o, k);
const plain = o => !!o && typeof o === 'object' && !Array.isArray(o);

export class FeatureError extends Error {
  constructor(violations) {
    const list = [...violations].sort((a, b) => violationId(a).localeCompare(violationId(b)));
    super(`invalid feature settings: ${list.map(v => v.message).join('; ')}`);
    this.name = 'FeatureError';
    this.code = 'FEATURE_INVALID';
    this.violations = list;
  }
  /** Stable, engine-independent identities (the parity contract): "code:key" or "code:key:rule". */
  get ids() { return [...new Set(this.violations.map(violationId))].sort(); }
}
const violationId = v => [v.code, v.key, ...(v.rule ? [v.rule] : [])].join(':');

/** Coerce a raw value (typed, or a string from env/CLI) to the key's type; returns {ok, value} or {ok:false, code}. */
function coerce(spec, raw) {
  if (spec.type === 'boolean') {
    if (typeof raw === 'boolean') return {ok: true, value: raw};
    if (raw === 'true' || raw === 'false') return {ok: true, value: raw === 'true'};
    return {ok: false, code: 'type'};
  }
  if (spec.type === 'integer') {
    let n = raw;
    if (typeof raw === 'string' && /^-?\d+$/u.test(raw.trim())) n = Number(raw.trim());
    if (typeof n !== 'number' || !Number.isSafeInteger(n)) return {ok: false, code: 'type'};
    if (n < spec.min || n > spec.max) return {ok: false, code: 'range', value: n};
    return {ok: true, value: n};
  }
  if (spec.type === 'enum') {
    if (typeof raw !== 'string') return {ok: false, code: 'type'};
    return spec.values.includes(raw) ? {ok: true, value: raw} : {ok: false, code: 'enum', value: raw};
  }
  return {ok: false, code: 'type'};
}
const describeSpec = spec => (spec.type === 'integer' ? `integer ${spec.min}..${spec.max}` : spec.type === 'enum' ? `one of ${spec.values.join('|')}` : 'boolean');
const active = (spec, v) => (spec.type === 'boolean' ? v === true : spec.type === 'integer' ? v > 0 : v !== 'off');

/** Validate a registry object (shape, defaults, presets, rules, legacy targets); returns the violations. */
export function registryViolations(reg) {
  const out = [], add = (code, key, message, rule) => out.push({code, key, message, ...(rule ? {rule} : {})});
  if (!plain(reg) || reg.version !== 1 || !plain(reg.features) || !plain(reg.presets)) return [{code: 'registry', key: '*', message: 'registry shape'}];
  const keys = Object.keys(reg.features);
  const ruleOk = (key, rule) => {
    const m = /^([^=]+)=(.*)$/u.exec(rule);
    if (!m || !own(reg.features, m[1])) return false;
    return coerce(reg.features[m[1]], m[2]).ok;
  };
  for (const key of keys) {
    const s = reg.features[key];
    if (!['boolean', 'integer', 'enum'].includes(s?.type) || !['retrieval', 'knowledge', 'delivery', 'runtime'].includes(s.layer)) { add('registry', key, `${key}: type/layer`); continue; }
    if (s.type === 'integer' && !(Number.isSafeInteger(s.min) && Number.isSafeInteger(s.max) && s.min <= s.max)) add('registry', key, `${key}: min/max`);
    if (s.type === 'enum' && !(Array.isArray(s.values) && s.values.length && s.values.every(v => typeof v === 'string'))) add('registry', key, `${key}: values`);
    if (!coerce(s, s.default).ok || typeof s.default === 'string' && s.type !== 'enum') add('registry', key, `${key}: default`);
    for (const r of [...(s.requires ?? []), ...(s.conflicts ?? [])]) if (!ruleOk(key, r)) add('registry', key, `${key}: rule ${r}`, r);
    if (typeof s.description !== 'string' || !s.description) add('registry', key, `${key}: description`);
  }
  for (const [name, p] of Object.entries(reg.presets)) {
    if (!plain(p)) { add('registry', `preset.${name}`, `preset ${name}: shape`); continue; }
    for (const [k, v] of Object.entries(p)) if (!own(reg.features, k) || !coerce(reg.features[k], v).ok || typeof v === 'string' && reg.features[k].type !== 'enum') add('registry', `preset.${name}`, `preset ${name}: ${k}`);
  }
  if (!own(reg.presets, reg.defaultPreset)) add('registry', 'defaultPreset', 'defaultPreset');
  const maps = [...Object.values(reg.legacy?.bench ?? {}).flatMap(e => [e.on ?? {}, e.off ?? {}]), ...Object.values(reg.legacy?.profile ?? {}).flatMap(e => Object.entries(e).filter(([k]) => k !== 'key').map(([, m]) => m))];
  for (const m of maps) for (const [k, v] of Object.entries(m)) if (!own(reg.features, k) || !coerce(reg.features[k], v).ok) add('registry', 'legacy', `legacy target ${k}`);
  for (const [path, e] of Object.entries(reg.legacy?.profile ?? {})) if (!own(reg.features, e.key)) add('registry', 'legacy', `legacy profile ${path}: key`);
  return out;
}

const REGISTRY = deepFreeze(JSON.parse(FEATURE_REGISTRY_BYTES.toString('utf8')));
{ const bad = registryViolations(REGISTRY); if (bad.length) throw new FeatureError(bad); }
export const featureRegistry = REGISTRY;
export const FEATURE_KEYS = Object.freeze(Object.keys(REGISTRY.features).sort());
export const PRESET_NAMES = Object.freeze(Object.keys(REGISTRY.presets).sort());

/** "k=v,k=v" or a JSON object -> raw overrides (values stay strings for "k=v"; resolveFeatures coerces them). */
export function parseOverrides(text) {
  if (text === undefined || text === null || text === '') return {};
  if (plain(text)) return {...text};
  const s = String(text).trim();
  if (!s) return {};
  if (s.startsWith('{')) {
    let obj;
    try { obj = JSON.parse(s); } catch { throw new FeatureError([{code: 'type', key: 'overrides', message: 'overrides: invalid JSON'}]); }
    if (!plain(obj)) throw new FeatureError([{code: 'type', key: 'overrides', message: 'overrides: JSON must be an object'}]);
    return obj;
  }
  const pairs = new Map(); // F1-audit CF4: "__proto__=1" becomes an own (unknown) key, never a prototype write
  for (const part of s.split(',').map(x => x.trim()).filter(Boolean)) {
    const i = part.indexOf('=');
    if (i <= 0) throw new FeatureError([{code: 'type', key: part, message: `overrides: expected key=value, got ${part}`}]);
    pairs.set(part.slice(0, i).trim(), part.slice(i + 1).trim());
  }
  return Object.fromEntries(pairs);
}

const getPath = (obj, path) => path.split('.').reduce((o, k) => (o && typeof o === 'object' && own(o, k) ? o[k] : undefined), obj);

/** Full resolution with provenance. Throws FeatureError with every violation. */
export function explainFeatures({preset, overrides, legacyBenchFlags, profile} = {}, {registry = REGISTRY} = {}) {
  const reg = registry, violations = [], add = (code, key, message, rule) => violations.push({code, key, message, ...(rule ? {rule} : {})});
  const values = {}, sources = {};
  for (const [k, s] of Object.entries(reg.features)) { values[k] = s.default; sources[k] = 'default'; }
  const set = (layer, map, label) => {
    for (const [k, raw] of Object.entries(map)) {
      if (!own(reg.features, k)) { add('unknown_key', k, `${label}: unknown feature ${k}`); continue; }
      const c = coerce(reg.features[k], raw);
      if (!c.ok) { add(c.code, k, `${label}: ${k} must be ${describeSpec(reg.features[k])}, got ${JSON.stringify(raw)}`); continue; }
      values[k] = c.value; sources[k] = layer;
    }
  };
  // profile.features shape
  const pf = profile && own(profile, 'features') ? profile.features : undefined;
  if (pf !== undefined && (!plain(pf) || Object.keys(pf).some(k => k !== 'preset' && k !== 'overrides') || (pf.overrides != null && !plain(pf.overrides)) || (pf.preset != null && typeof pf.preset !== 'string'))) { // null = absent (as in Python)
    add('profile_shape', 'features', 'profile.features must be {preset?, overrides?}');
  }
  const pfOk = plain(pf) ? pf : {};
  // preset
  const presetName = preset ?? pfOk.preset ?? reg.defaultPreset;
  if (!own(reg.presets, presetName)) add('unknown_preset', String(presetName), `unknown preset ${presetName}; expected ${Object.keys(reg.presets).join('|')}`);
  else set('preset', reg.presets[presetName], `preset ${presetName}`);
  // legacy: bench flags, then profile paths
  if (legacyBenchFlags !== undefined && legacyBenchFlags !== null) {
    const flags = new Set(typeof legacyBenchFlags === 'string' ? legacyBenchFlags.split(',').map(x => x.trim()).filter(Boolean) : [...legacyBenchFlags]);
    const presetGiven = preset !== undefined && preset !== null;
    for (const [flag, e] of Object.entries(reg.legacy?.bench ?? {})) {
      if (!presetGiven) { set('legacy', (flags.has(flag) ? e.on : e.off) ?? {}, `legacy bench ${flag}`); continue; }
      // With an explicit preset the legacy flags never override: a PRESENT flag must agree with the preset, and an
      // absent flag means nothing (its "off" map is legacy-mode only).
      if (!flags.has(flag)) continue;
      for (const [k, raw] of Object.entries(e.on ?? {})) {
        const c = coerce(reg.features[k], raw);
        if (c.ok && values[k] !== c.value) add('legacy_conflict', k, `legacy bench flag ${flag} sets ${k}=${c.value} but preset ${presetName} has ${values[k]}`, flag);
      }
    }
  }
  const legacyPrimary = {};
  // F1-audit CF4: with an explicit preset (argument or profile.features.preset) a legacy profile path whose primary key
  // contradicts the preset is a legacy_conflict (README: never a silent mixed state); an agreeing one applies as before.
  const presetExplicit = (preset !== undefined && preset !== null) || (pfOk.preset !== undefined && pfOk.preset !== null);
  for (const [path, e] of Object.entries(reg.legacy?.profile ?? {})) {
    const v = profile ? getPath(profile, path) : undefined;
    if (v === undefined) continue;
    const sv = String(v), m = sv !== 'key' && own(e, sv) ? e[sv] : undefined; // own entries only (never 'key' / prototype names)
    if (!m) { add('type', path, `${path}: unsupported legacy value ${JSON.stringify(v)}`); continue; }
    if (presetExplicit && own(reg.presets, presetName) && own(m, e.key)) {
      const c = coerce(reg.features[e.key], m[e.key]);
      if (c.ok && values[e.key] !== c.value) { add('legacy_conflict', e.key, `legacy ${path}=${JSON.stringify(v)} sets ${e.key}=${c.value} but preset ${presetName} has ${values[e.key]}`, path); continue; }
    }
    set('legacy', m, `legacy ${path}`);
    if (own(m, e.key)) legacyPrimary[e.key] = {path, value: m[e.key]};
  }
  // profile.features.overrides, then call overrides
  let callOverrides = {};
  try { callOverrides = parseOverrides(overrides); } catch (err) { violations.push(...(err.violations ?? [{code: 'type', key: 'overrides', message: String(err.message)}])); }
  const explicit = [['profile', plain(pfOk.overrides) ? pfOk.overrides : {}, 'profile.features.overrides'], ['override', callOverrides, 'overrides']];
  for (const [layer, map, label] of explicit) {
    set(layer, map, label);
    for (const [k, raw] of Object.entries(map)) {
      const lp = legacyPrimary[k];
      if (!lp || !own(reg.features, k)) continue;
      const c = coerce(reg.features[k], raw);
      if (c.ok && c.value !== lp.value) add('legacy_conflict', k, `${label}: ${k}=${c.value} contradicts legacy ${lp.path} (${lp.value})`);
    }
  }
  // requires / conflicts on the resolved values
  for (const [k, s] of Object.entries(reg.features)) {
    if (!active(s, values[k])) continue;
    for (const r of s.requires ?? []) {
      const [, tk, tv] = /^([^=]+)=(.*)$/u.exec(r);
      if (values[tk] !== coerce(reg.features[tk], tv).value) add('requires', k, `${k}=${values[k]} requires ${r} (got ${values[tk]})`, r);
    }
    for (const r of s.conflicts ?? []) {
      const [, tk, tv] = /^([^=]+)=(.*)$/u.exec(r);
      if (values[tk] === coerce(reg.features[tk], tv).value) add('conflicts', k, `${k}=${values[k]} conflicts with ${r}`, r);
    }
  }
  if (violations.length) throw new FeatureError(violations);
  const features = Object.freeze(Object.fromEntries(Object.keys(values).sort().map(k => [k, values[k]])));
  return {features, digest: featureDigest(features), preset: presetName, sources: Object.freeze({...sources})};
}

/** Resolved features (frozen object with every key). Throws FeatureError. */
export function resolveFeatures(input = {}, options = {}) { return explainFeatures(input, options).features; }

/** Canonical JSON (keys sorted, no whitespace) -> sha256 hex. Python: json.dumps(x, sort_keys=True, separators=(',',':'), ensure_ascii=False). */
export function canonicalFeatureJson(resolved) {
  return JSON.stringify(Object.fromEntries(Object.keys(resolved).sort().map(k => [k, resolved[k]])));
}
export function featureDigest(resolved) { return createHash('sha256').update(canonicalFeatureJson(resolved), 'utf8').digest('hex'); }

/** One row per key, ordered by layer then key: type, range/values, default, rules, description and each preset's value. */
export function describeFeatures({registry = REGISTRY} = {}) {
  const order = ['retrieval', 'knowledge', 'delivery', 'runtime'];
  const presetValues = Object.fromEntries(Object.keys(registry.presets).map(p => [p, explainFeatures({preset: p}, {registry}).features]));
  return Object.entries(registry.features)
    .sort(([a, x], [b, y]) => order.indexOf(x.layer) - order.indexOf(y.layer) || a.localeCompare(b))
    .map(([key, s]) => ({key, layer: s.layer, type: s.type, ...(s.type === 'enum' ? {values: [...s.values]} : {}), ...(s.type === 'integer' ? {min: s.min, max: s.max} : {}),
      default: s.default, requires: [...(s.requires ?? [])], conflicts: [...(s.conflicts ?? [])], description: s.description,
      presets: Object.fromEntries(Object.entries(presetValues).map(([p, f]) => [p, f[key]]))}));
}
