"""Single source for the production run contract (JSON shared with Node)."""
import json, os, math, hashlib
from pathlib import Path
from types import MappingProxyType
try:
    from .feature_registry import FEATURE_REGISTRY_BYTES, FeatureError, explain_features, registry_violations, feature_digest
except ImportError:
    from feature_registry import FEATURE_REGISTRY_BYTES, FeatureError, explain_features, registry_violations, feature_digest
_CONTRACT_BYTES = Path(__file__).with_name('contract-v54.json').read_bytes()
_POLICY_BYTES = (Path(__file__).resolve().parents[1]/'packages/memory-standalone/src/runtime/cognition-policy.json').read_bytes()
_POLICY = json.loads(_POLICY_BYTES)
CONTRACT = {**json.loads(_CONTRACT_BYTES), **_POLICY}
CONTRACT['selectorPrompt']='\n'.join(_POLICY['promptSections']['selector'].values())
CONTRACT['answerPolicy']='\n'.join(_POLICY['promptSections']['answer'].values())
# F1-C1: the feature registry is part of the run contract (same bytes in Node: cognition_v54.mjs).
CONTRACT_SHA256 = hashlib.sha256(_CONTRACT_BYTES+b'\0'+_POLICY_BYTES+b'\0'+FEATURE_REGISTRY_BYTES).hexdigest()
# Bench flag rules (objectvectors requires organize, semantic conflicts tiereddream, ...) are a registry-shaped table in
# contract-v54.json (configRules) checked by the same generic engine as the feature registry; no hand-written rules.
_RULES = CONTRACT['configRules']
if registry_violations(_RULES): raise FeatureError(registry_violations(_RULES))
_BINDINGS = CONTRACT['featureBindings']

def _bound(features):
    """Bench booleans that mirror registry keys (featureBindings): flag = (features[key] == value)."""
    return {flag: features[b['key']] == b['value'] for flag, b in _BINDINGS.items()}

def _check_features(features):
    if not isinstance(features, dict):raise ValueError('configuration contract mismatch')
    try:
        resolved = explain_features(overrides=features)['features']  # overrides name every key: preset-independent
    except FeatureError as exc:
        raise ValueError(str(exc)) from exc
    if set(resolved) != set(features) or any(resolved[k] != features[k] or type(resolved[k]) is not type(features[k]) for k in resolved):
        raise ValueError('configuration contract mismatch: features must be a complete resolved feature set')
    return resolved

def validate_config(result):
    if set(result) != {'version', 'features', *CONTRACT['configSpec']} or result['version'] != CONTRACT['version']:
        raise ValueError('configuration contract mismatch')
    for key, spec in CONTRACT['configSpec'].items():
        v = result[key]; kind = spec['type']
        if kind == 'boolean':
            valid = type(v) is bool
        else:
            valid = (type(v) is int if kind == 'integer' else type(v) in (int,float)) and spec['minimum'] <= v <= spec['maximum'] and math.isfinite(v)
        if not valid: raise ValueError('invalid V5.4 configuration: '+spec.get('label',key))
    try:
        explain_features(overrides={k: result[k] for k in _RULES['features']}, registry=_RULES)
    except FeatureError as exc:
        raise ValueError(str(exc)) from exc
    features = _check_features(result['features'])
    if features['retrieval.rawRag'] and any(result[k] for k in ('organize','objectvectors','objectaudit','semanticdemand','valuedream','tiereddream','encyclopedia','arithmetic')):
        raise ValueError('B0 raw RAG conflicts with additional knowledge/demand/arithmetic flags')
    for flag, value in _bound(features).items():
        if result[flag] != value:raise ValueError(f'configuration contract mismatch: {flag} must equal {_BINDINGS[flag]["key"]}=={json.dumps(_BINDINGS[flag]["value"])}')
    return MappingProxyType({**result, 'features': dict(features)})

def resolve_features_env(e, flags):
    """F1-C1: registry resolution for the bench. CHE_MEMORY_FEATURE_PRESET (A|B|C|D) and CHE_MEMORY_FEATURE_OVERRIDES
    (JSON or k=v,k=v); the CHE_MEMORY_V52_FEATURES flags are the legacy layer. Legacy mode (no preset): the flags map
    through registry.legacy.bench (present -> on, absent -> off) on top of the default preset. Preset mode: a present
    flag must agree with the preset (legacy_conflict otherwise) and absent flags mean nothing (registry engine rule)."""
    preset = (e.get('CHE_MEMORY_FEATURE_PRESET') or '').strip() or None
    overrides = e.get('CHE_MEMORY_FEATURE_OVERRIDES') or ''
    try:
        return explain_features(preset=preset, overrides=overrides, legacy_bench_flags=sorted(flags))
    except FeatureError as exc:
        raise ValueError(str(exc)) from exc

def resolve_config(env=None):
    e = os.environ if env is None else env
    raw=e.get('CHE_MEMORY_V52_FEATURES','all')
    flags={x.strip() for x in raw.split(',') if x.strip()}
    if 'all' in flags:flags=(flags-{'all'})|set(CONTRACT['features'])
    if not set(CONTRACT['features'])<=flags or flags-set(CONTRACT['features'])-set(CONTRACT['optional']):
        raise ValueError('V5.4 requires the unified profile (all); optional dateproof/compact/organize/replay/arithmetic/objectvectors/objectaudit/semanticdemand/valuedream/tiereddream/xactivation. Run archived V5.3.9 for historical ablations.')
    if e.get('CHE_MEMORY_V51_EXPERIMENT','a123') not in ('a123','unified',''):
        raise ValueError('V5.4 uses one unified profile; historical experiments belong to V5.3.9')
    features=resolve_features_env(e, flags&set(CONTRACT['optional']))['features']
    result={'version':CONTRACT['version'],'previewBytes':int(e.get('CHE_MEMORY_V53_PREVIEW_BYTES',CONTRACT['previewBytes'])),'candidateBytes':int(e.get('CHE_MEMORY_V53_CANDIDATE_BYTES',CONTRACT['candidateBytes'])),'deliveryBytes':int(e.get('CHE_MEMORY_V52_DELIVERY_MAX_BYTES',CONTRACT['deliveryBytes'])),'cosMin':float(e.get('CHE_MEMORY_V52_COS_MIN',CONTRACT['cosMin'])),'compact':'compact' in flags,'dateproof':'dateproof' in flags,'organize':'organize' in flags,'replay':'replay' in flags,'arithmetic':'arithmetic' in flags}
    result['objectIndexRamMiB']=int(e.get('CHE_MEMORY_OBJECT_INDEX_RAM_MIB',CONTRACT['objectIndexRamMiB']))
    result['objectVectorBudget']=int(e.get('CHE_MEMORY_OBJECT_VECTOR_BUDGET',CONTRACT['objectVectorBudget']))
    result.update({k:k in flags for k in ("objectvectors","objectaudit","semanticdemand","valuedream","tiereddream","xactivation","sufficiency","encyclopedia","semantic")})
    # semantic / sufficiency / xactivation follow the registry (contract featureBindings); presets carry
    # retrieval.crossActivation, so `--preset A|B|C|D` alone gives each preset its whole pipeline (F1-audit CF1).
    result.update(_bound(features))
    if result["xactivation"]:result["semanticdemand"]=True
    result['features']=features
    return validate_config(result)

def feature_info(config):
    """Digest and resolved table of a resolved config (run config / diagnostics)."""
    return {'digest': feature_digest(config['features']), 'features': dict(config['features'])}

def _sections(config, part):
    if (config.get('features') or {}).get('delivery.promptSet') == 'baseline':
        return CONTRACT['promptSetsBaseline']['promptSections'][part]
    return CONTRACT['promptSections'][part]

def _rules(config):
    """F1-audit CF1: the answer's hard rules and arithmetic rule follow delivery.promptSet like the prompt sections."""
    return CONTRACT['promptSetsBaseline'] if (config.get('features') or {}).get('delivery.promptSet') == 'baseline' else CONTRACT

def answer_contract(config):
    if '\n'.join(CONTRACT['promptSections']['answer'].values())!=CONTRACT['answerPolicy']:raise ValueError('prompt registry mismatch')
    policy='\n'.join(_sections(config,'answer').values())
    rules=_rules(config)
    base=policy+'\n\n【硬性约束 · 反脑补】'+rules[('hardRulesDateproof' if config['dateproof'] else 'hardRules') if config.get('xactivation') else ('legacyHardRulesDateproof' if config['dateproof'] else 'legacyHardRules')]
    if config['arithmetic']:base+='\n'+rules['arithmeticRule']
    if config.get('semantic'):base+='\n'+CONTRACT['knowledgeRule']
    return base
