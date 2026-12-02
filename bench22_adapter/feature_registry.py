# [V6 ARCH-NOTE] Python 解析共享功能注册表的镜像；与 JS feature-registry 的预设、错误及取值合同联动。
"""Python twin of packages/memory-standalone/src/runtime/feature-registry.mjs (F1 / FD2).

Same JSON, same generic table-driven engine (no per-key code): coercion, preset < legacy < profile < overrides,
requires/conflicts on active keys, every violation reported at once with engine-independent ids
("code:key" or "code:key:rule"). The shared parity fixture (packages/memory-standalone/test/fixtures/
feature-registry-parity.json) is run against both engines.
"""
import hashlib
import json
import math
import re
from pathlib import Path

REGISTRY_PATH = Path(__file__).resolve().parents[1] / 'packages/memory-standalone/src/runtime/feature-registry.json'
FEATURE_REGISTRY_BYTES = REGISTRY_PATH.read_bytes()

# ECMAScript String.prototype.trim() whitespace (WhiteSpace + LineTerminator), not Python's str.isspace().
_JS_WS = '\t\n\v\f\r                  　﻿'
_SAFE = 2 ** 53 - 1
_RULE = re.compile(r'^([^=]+)=(.*)$', re.S)
_INT = re.compile(r'^-?[0-9]+$')


def _trim(s):
    return s.strip(_JS_WS)


def _plain(o):
    return isinstance(o, dict)


def _js_string(v):
    if v is True:
        return 'true'
    if v is False:
        return 'false'
    if v is None:
        return 'null'
    if isinstance(v, float) and v.is_integer() and abs(v) < 1e21:
        return str(int(v))
    if isinstance(v, (list, tuple)):  # JS String(array): elements joined by ',', null/undefined -> ''
        return ','.join('' if x is None else _js_string(x) for x in v)
    if isinstance(v, dict):
        return '[object Object]'
    return str(v)


def _js_json(v):
    return json.dumps(v, ensure_ascii=False, separators=(',', ':'))


def _violation_id(v):
    return ':'.join([v['code'], v['key']] + ([v['rule']] if v.get('rule') else []))


class FeatureError(ValueError):
    """Every violated rule; .ids are the stable parity identities (sorted, unique)."""

    def __init__(self, violations):
        self.violations = sorted(violations, key=_violation_id)
        super().__init__('invalid feature settings: ' + '; '.join(v['message'] for v in self.violations))
        self.code = 'FEATURE_INVALID'

    @property
    def ids(self):
        return sorted({_violation_id(v) for v in self.violations})


def _is_int(n):
    return type(n) is int or (type(n) is float and math.isfinite(n) and n.is_integer())


def coerce(spec, raw):
    t = spec.get('type')
    if t == 'boolean':
        if type(raw) is bool:
            return True, raw, None
        if raw in ('true', 'false') and isinstance(raw, str):
            return True, raw == 'true', None
        return False, None, 'type'
    if t == 'integer':
        n = raw
        if isinstance(raw, str) and _INT.match(_trim(raw)):
            n = int(_trim(raw))
        if type(n) is bool or not _is_int(n) or abs(n) > _SAFE:
            return False, None, 'type'
        n = int(n)
        if n < spec['min'] or n > spec['max']:
            return False, n, 'range'
        return True, n, None
    if t == 'enum':
        if not isinstance(raw, str):
            return False, None, 'type'
        return (True, raw, None) if raw in spec['values'] else (False, raw, 'enum')
    return False, None, 'type'


def _describe_spec(spec):
    if spec['type'] == 'integer':
        return f"integer {spec['min']}..{spec['max']}"
    if spec['type'] == 'enum':
        return 'one of ' + '|'.join(spec['values'])
    return 'boolean'


def _active(spec, v):
    if spec['type'] == 'boolean':
        return v is True
    if spec['type'] == 'integer':
        return v > 0
    return v != 'off'


def registry_violations(reg):
    out = []

    def add(code, key, message, rule=None):
        out.append({'code': code, 'key': key, 'message': message, **({'rule': rule} if rule else {})})
    if not _plain(reg) or reg.get('version') != 1 or type(reg.get('version')) is bool or not _plain(reg.get('features')) or not _plain(reg.get('presets')):
        return [{'code': 'registry', 'key': '*', 'message': 'registry shape'}]
    feats = reg['features']

    def rule_ok(rule):
        m = _RULE.match(rule) if isinstance(rule, str) else None
        if not m or m.group(1) not in feats:
            return False
        return coerce(feats[m.group(1)], m.group(2))[0]
    for key, s in feats.items():
        if not _plain(s) or s.get('type') not in ('boolean', 'integer', 'enum') or s.get('layer') not in ('retrieval', 'knowledge', 'delivery', 'runtime'):
            add('registry', key, f'{key}: type/layer')
            continue
        if s['type'] == 'integer' and not (type(s.get('min')) is int and type(s.get('max')) is int and abs(s['min']) <= _SAFE and abs(s['max']) <= _SAFE and s['min'] <= s['max']):
            add('registry', key, f'{key}: min/max')
        if s['type'] == 'enum' and not (isinstance(s.get('values'), list) and s['values'] and all(isinstance(v, str) for v in s['values'])):
            add('registry', key, f'{key}: values')
        try:
            dok = coerce(s, s.get('default'))[0]
        except (KeyError, TypeError):
            dok = False
        if not dok or (isinstance(s.get('default'), str) and s['type'] != 'enum'):
            add('registry', key, f'{key}: default')
        for r in list(s.get('requires') or []) + list(s.get('conflicts') or []):
            if not rule_ok(r):
                add('registry', key, f'{key}: rule {r}', r)
        if not isinstance(s.get('description'), str) or not s['description']:
            add('registry', key, f'{key}: description')
    for name, p in reg['presets'].items():
        if not _plain(p):
            add('registry', f'preset.{name}', f'preset {name}: shape')
            continue
        for k, v in p.items():
            if k not in feats or not coerce(feats[k], v)[0] or (isinstance(v, str) and feats[k]['type'] != 'enum'):
                add('registry', f'preset.{name}', f'preset {name}: {k}')
    if not isinstance(reg.get('defaultPreset'), str) or reg['defaultPreset'] not in reg['presets']:
        add('registry', 'defaultPreset', 'defaultPreset')
    legacy = reg.get('legacy') if _plain(reg.get('legacy')) else {}
    maps = []
    for e in (legacy.get('bench') or {}).values():
        maps += [e.get('on') or {}, e.get('off') or {}]
    for e in (legacy.get('profile') or {}).values():
        maps += [m for k, m in e.items() if k != 'key']
    for m in maps:
        for k, v in m.items():
            if k not in feats or not coerce(feats[k], v)[0]:
                add('registry', 'legacy', f'legacy target {k}')
    for path, e in (legacy.get('profile') or {}).items():
        if e.get('key') not in feats:
            add('registry', 'legacy', f'legacy profile {path}: key')
    return out


def load_registry(raw_bytes=None):
    reg = json.loads((raw_bytes if raw_bytes is not None else FEATURE_REGISTRY_BYTES).decode('utf-8'))
    bad = registry_violations(reg)
    if bad:
        raise FeatureError(bad)
    return reg


REGISTRY = load_registry()
FEATURE_KEYS = tuple(sorted(REGISTRY['features']))
PRESET_NAMES = tuple(sorted(REGISTRY['presets']))


def _reject_constant(name):
    raise ValueError(name)


def parse_overrides(text):
    """'k=v,k=v' or a JSON object (text or dict) -> raw overrides; values of 'k=v' stay strings."""
    if text is None or text == '':
        return {}
    if _plain(text):
        return dict(text)
    s = _trim(_js_string(text))
    if not s:
        return {}
    if s.startswith('{'):
        try:
            obj = json.loads(s, parse_constant=_reject_constant)
        except ValueError:
            raise FeatureError([{'code': 'type', 'key': 'overrides', 'message': 'overrides: invalid JSON'}])
        if not _plain(obj):
            raise FeatureError([{'code': 'type', 'key': 'overrides', 'message': 'overrides: JSON must be an object'}])
        return obj
    out = {}
    for part in [_trim(x) for x in s.split(',')]:
        if not part:
            continue
        i = part.find('=')
        if i <= 0:
            raise FeatureError([{'code': 'type', 'key': part, 'message': f'overrides: expected key=value, got {part}'}])
        out[_trim(part[:i])] = _trim(part[i + 1:])
    return out


def _get_path(obj, path):
    for k in path.split('.'):
        if _plain(obj) and k in obj:
            obj = obj[k]
        else:
            return None, False
    return obj, True


def explain_features(preset=None, overrides=None, legacy_bench_flags=None, profile=None, registry=None):
    """Full resolution with provenance -> {features, digest, preset, sources}. Raises FeatureError."""
    reg = REGISTRY if registry is None else registry
    feats = reg['features']
    violations = []

    def add(code, key, message, rule=None):
        violations.append({'code': code, 'key': key, 'message': message, **({'rule': rule} if rule else {})})
    values = {k: s['default'] for k, s in feats.items()}
    sources = {k: 'default' for k in feats}

    def put(layer, mapping, label):
        for k, raw in mapping.items():
            if k not in feats:
                add('unknown_key', k, f'{label}: unknown feature {k}')
                continue
            ok, v, code = coerce(feats[k], raw)
            if not ok:
                add(code, k, f'{label}: {k} must be {_describe_spec(feats[k])}, got {_js_json(raw)}')
                continue
            values[k] = v
            sources[k] = layer
    pf = profile['features'] if _plain(profile) and 'features' in profile else None
    has_pf = _plain(profile) and 'features' in profile
    if has_pf and (not _plain(pf) or any(k not in ('preset', 'overrides') for k in pf)
                   or ('overrides' in pf and pf['overrides'] is not None and not _plain(pf['overrides']))
                   or ('preset' in pf and pf['preset'] is not None and not isinstance(pf['preset'], str))):
        add('profile_shape', 'features', 'profile.features must be {preset?, overrides?}')
    pf_ok = pf if _plain(pf) else {}
    preset_name = preset if preset is not None else (pf_ok.get('preset') if pf_ok.get('preset') is not None else reg['defaultPreset'])
    if not isinstance(preset_name, str) or preset_name not in reg['presets']:
        add('unknown_preset', _js_string(preset_name), f"unknown preset {_js_string(preset_name)}; expected {'|'.join(reg['presets'])}")
    else:
        put('preset', reg['presets'][preset_name], f'preset {preset_name}')
    legacy = reg.get('legacy') if _plain(reg.get('legacy')) else {}
    if legacy_bench_flags is not None:
        if isinstance(legacy_bench_flags, str):
            flags = {_trim(x) for x in legacy_bench_flags.split(',') if _trim(x)}
        else:
            flags = set(legacy_bench_flags)
        preset_given = preset is not None
        for flag, e in (legacy.get('bench') or {}).items():
            if not preset_given:
                put('legacy', (e.get('on') if flag in flags else e.get('off')) or {}, f'legacy bench {flag}')
                continue
            # With an explicit preset the legacy flags never override: a PRESENT flag must agree with the preset; an
            # absent flag means nothing (its "off" map is legacy-mode only).
            if flag not in flags:
                continue
            for k, raw in (e.get('on') or {}).items():
                ok, v, _ = coerce(feats[k], raw) if k in feats else (False, None, None)
                if ok and (values[k] != v or type(values[k]) is not type(v)):
                    add('legacy_conflict', k, f'legacy bench flag {flag} sets {k}={_js_string(v)} but preset {_js_string(preset_name)} has {_js_string(values[k])}', flag)
    legacy_primary = {}
    # F1-audit CF4: an explicit preset contradicted by a legacy profile path's primary key -> legacy_conflict
    preset_explicit = preset is not None or pf_ok.get('preset') is not None
    for path, e in (legacy.get('profile') or {}).items():
        v, found = _get_path(profile, path) if profile else (None, False)
        if not found:
            continue
        sv = _js_string(v)
        m = e.get(sv) if sv != 'key' else None  # own entries only (never 'key')
        if not m:
            add('type', path, f'{path}: unsupported legacy value {_js_json(v)}')
            continue
        if preset_explicit and isinstance(preset_name, str) and preset_name in reg['presets'] and e.get('key') in m:
            ok, cv, _ = coerce(feats[e['key']], m[e['key']])
            if ok and (values[e['key']] != cv or type(values[e['key']]) is not type(cv)):
                add('legacy_conflict', e['key'], f"legacy {path}={_js_json(v)} sets {e['key']}={_js_string(cv)} but preset {preset_name} has {_js_string(values[e['key']])}", path)
                continue
        put('legacy', m, f'legacy {path}')
        if e.get('key') in m:
            legacy_primary[e['key']] = (path, m[e['key']])
    call_overrides = {}
    try:
        call_overrides = parse_overrides(overrides)
    except FeatureError as err:
        violations.extend(err.violations)
    explicit = [('profile', pf_ok.get('overrides') if _plain(pf_ok.get('overrides')) else {}, 'profile.features.overrides'),
                ('override', call_overrides, 'overrides')]
    for layer, mapping, label in explicit:
        put(layer, mapping, label)
        for k, raw in mapping.items():
            lp = legacy_primary.get(k)
            if not lp or k not in feats:
                continue
            ok, v, _ = coerce(feats[k], raw)
            if ok and v != lp[1]:
                add('legacy_conflict', k, f'{label}: {k}={_js_string(v)} contradicts legacy {lp[0]} ({_js_string(lp[1])})')
    for k, s in feats.items():
        if not _active(s, values[k]):
            continue
        for r in s.get('requires') or []:
            tk, tv = _RULE.match(r).groups()
            want = coerce(feats[tk], tv)[1]
            if values[tk] != want or type(values[tk]) is not type(want):
                add('requires', k, f'{k}={_js_string(values[k])} requires {r} (got {_js_string(values[tk])})', r)
        for r in s.get('conflicts') or []:
            tk, tv = _RULE.match(r).groups()
            want = coerce(feats[tk], tv)[1]
            if values[tk] == want and type(values[tk]) is type(want):
                add('conflicts', k, f'{k}={_js_string(values[k])} conflicts with {r}', r)
    if violations:
        raise FeatureError(violations)
    features = {k: values[k] for k in sorted(values)}
    return {'features': features, 'digest': feature_digest(features), 'preset': preset_name, 'sources': dict(sources)}


def resolve_features(preset=None, overrides=None, legacy_bench_flags=None, profile=None, registry=None):
    return explain_features(preset, overrides, legacy_bench_flags, profile, registry)['features']


def canonical_feature_json(resolved):
    return json.dumps({k: resolved[k] for k in sorted(resolved)}, ensure_ascii=False, separators=(',', ':'))


def feature_digest(resolved):
    return hashlib.sha256(canonical_feature_json(resolved).encode('utf-8')).hexdigest()


def describe_features(registry=None):
    reg = REGISTRY if registry is None else registry
    order = ['retrieval', 'knowledge', 'delivery', 'runtime']
    preset_values = {p: explain_features(preset=p, registry=reg)['features'] for p in reg['presets']}
    rows = []
    for key, s in sorted(reg['features'].items(), key=lambda kv: (order.index(kv[1]['layer']), kv[0])):
        row = {'key': key, 'layer': s['layer'], 'type': s['type']}
        if s['type'] == 'enum':
            row['values'] = list(s['values'])
        if s['type'] == 'integer':
            row.update(min=s['min'], max=s['max'])
        row.update(default=s['default'], requires=list(s.get('requires') or []), conflicts=list(s.get('conflicts') or []),
                   description=s['description'], presets={p: f[key] for p, f in preset_values.items()})
        rows.append(row)
    return rows
