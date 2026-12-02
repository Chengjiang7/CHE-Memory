// [V6 ARCH-NOTE] MemoryAgent 的提取/应用路径与语义 Ledger 的 Dreaming 不是同一个实现。
// 检查其模型请求、证据和 FileStore apply/commitAgentResult；不可把旧认知目录与 semantic-ledger 对象直接等同。
import {previewRuleCandidates} from './cognition/structured-r4.mjs';
import {SummaryStore} from './cognition/summary-store.mjs';
import {memoryTypes,validateTypeCandidate} from './cognition/memory-types.mjs';
import { readFile } from 'node:fs/promises';
import { refKey } from '../../memory-filestore/src/storage/ledger.mjs';
import { issue, safeName } from '../../memory-filestore/src/storage/fsio.mjs';
import { sourceKey } from '../../memory-filestore/src/storage/state.mjs';
import { codepointSelector, segmentDiscourse } from '../../memory-filestore/src/semantics/discourse.mjs';
import { termFrequencies } from '../../memory-filestore/src/index/tokenizer.mjs';
import { authorityFor, loadProfile } from './profile.mjs';
import { MemoryRuntime } from './runtime/runtime.mjs';
import { modelRouter } from './runtime/router.mjs';

const contract = JSON.parse(await readFile(new URL('../prompts/extract-v4.json', import.meta.url), 'utf8'));
const KINDS = new Set(['observation', 'preference', 'inference']);
const OPS = new Set(['insert', 'update', 'delete']);
const ACTIONS = new Set(['retain', 'replace', 'promote', 'dismiss']);
const configured = (profile, scopeId) =>
  profile.principal.admin === true && profile.principal.readOnly !== true && profile.memoryAgent?.enabled === true &&
  profile.grants.some(grant => grant.scopeId === scopeId && grant.memoryAgent === true);
const topicKey = topic => topic.normalize('NFKC').toLocaleLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
const explicitPreference = /^(?:(?:一般|平时|长期|一直|通常|最)*我(?:一般|平时|长期|通常|一直|最|现在|如今|目前)*(?:喜欢|更喜欢|更偏好|偏好|倾向|习惯|更愿意|不喜欢|讨厌)|i\s+(?:(?:really|generally|usually|always)\s+)?(?:prefer|like|love|dislike|hate|tend\s+to)\b)/iu;
// R6: a narrow auto-admission rule for direct, durable instructions. Unclear cases remain reviewable.
const DURABLE_DIRECTIVES=new Set(['standing_instruction','constraint']);
const durableCue=/(以后|今后|从今|长期|一直|始终|每次|任何时候|一律|不得|不允许|必须|禁止|规则|规范|always|from now on|going forward|must|never|every time)/iu;
const temporaryCue=/(今天|今晚|这次|本轮|暂时|先不要|仅此一次|for now|this time|today|tonight|temporarily)/iu;
const attributedCue=/(?:他|她|他们|别人|朋友|同事|老师|作者)(?:说|要求|规定|表示|让我)|\b(?:he|she|they|someone|my friend)\s+(?:said|asked|requires?|told)\b/iu;
const predicates = { observation: 'memory_observation', preference: 'memory_preference', inference: 'memory_impression' };

function chunksFor(binding, body) {
  const chars = Array.from(body.toString('utf8'));
  const chunks = [];
  const cap = 2400;
  for (let start = 0; start < chars.length;) {
    let end = Math.min(start + cap, chars.length);
    if (end < chars.length) {
      const partial = chars.slice(start, end);
      const partialStr = partial.join('');
      const paraIdx = partialStr.lastIndexOf('\n\n');
      const boundary = paraIdx > cap / 2
        ? Array.from(partialStr.slice(0, paraIdx + 2)).length - 1
        : partial.findLastIndex(c => /[。！？.!?\n]/u.test(c));
      if (boundary > cap / 2) end = start + boundary + 1;
    }
    const text = chars.slice(start, end).join('');
    if (text.trim()) chunks.push({ start, end, text,
      jobId: safeName(JSON.stringify([binding.subjectId, binding.scopeId, binding.result.ref, start, end])) });
    start = end;
  }
  return chunks;
}

function parseModelJSON(content) {
  if (typeof content !== 'string' || !content.trim())
    throw issue('MODEL_OUTPUT_INVALID', 'agent.extract', 'empty model response');
  const trimmed = content.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const raw = fenced ? fenced[1].trim() : trimmed;
  try { return JSON.parse(raw); } catch {}
  const first = raw.indexOf('{');
  const last = raw.lastIndexOf('}');
  if (first !== -1 && last > first) {
    try { return JSON.parse(raw.slice(first, last + 1)); } catch {}
  }
  throw issue('MODEL_OUTPUT_INVALID', 'agent.extract', 'model output is not valid JSON');
}

const normQuote = text => text.normalize('NFKC').trim().replace(/[。！？.!?，,；;：:]+$/u, '').replace(/\s+/gu, ' ');

/**
 * M03 Memory Encoding (LangMem Insert/Update/Delete + Honcho Observer-Observed + ZeroMem verbatim grounding).
 */
function evidenceCandidates(content, binding, sourceRecord, chunk, types=memoryTypes()) {
  const shell = parseModelJSON(content);
  if (!Array.isArray(shell?.candidates) || shell.candidates.length > 8)
    throw issue('MODEL_OUTPUT_INVALID', 'agent.extract', 'expected a candidates array with up to 8 items');
  const units = segmentDiscourse(sourceRecord, chunk.text, binding).units;
  const chars = Array.from(chunk.text);
  const candidates = shell.candidates.flatMap((candidate, index) => {
    const type=validateTypeCandidate(types,candidate);
    const {kind:memoryType, topic, claim, quote, op = 'insert', observer, observed } = candidate ?? {};
    const kind=type.base;
    const normalizedOp = OPS.has(op) ? op : 'insert';
    if (!KINDS.has(kind) ||
        typeof topic !== 'string' || topic.length > 120 || !topicKey(topic) ||
        typeof claim !== 'string' || !claim.trim() || claim.length > 600 ||
        typeof quote !== 'string' || !quote.trim() || quote.length > 600 ||
        (kind !== 'inference' && normalizedOp !== 'delete' && normQuote(claim) !== normQuote(quote)))
      throw issue('MODEL_OUTPUT_INVALID', 'agent.extract', `invalid candidate at index ${index}`);
    const qTrim = quote.trim();
    const qNorm = normQuote(quote);
    let matching = units.filter(unit => {
      const { start, end } = unit.sourceRef.selector.coordinates;
      const seg = chars.slice(start, end).join('').trim();
      return seg === qTrim || (qNorm.length > 0 && normQuote(seg) === qNorm);
    });
    let start, end, unit;
    if (matching.length) {
      unit = matching[0];
      ({ start, end } = unit.sourceRef.selector.coordinates);
    } else {
      const byteIdx = chunk.text.indexOf(qTrim);
      if (byteIdx === -1) return [];
      start = Array.from(chunk.text.slice(0, byteIdx)).length;
      end = start + Array.from(qTrim).length;
      matching = units.filter(u => u.sourceRef.selector.coordinates.end > start && u.sourceRef.selector.coordinates.start < end);
      unit = matching[0];
    }
    const speakerId = binding.identity?.speakerId ?? sourceRecord.payload.speakerId ?? 'unknown';
    const direct = matching.length > 0 && matching.every(hit => hit.speakerId === speakerId && hit.utteranceAct === 'assert' && !hit.reportedHolderId);
    const durableDirective=DURABLE_DIRECTIVES.has(memoryType);
    const directDurable=durableDirective && speakerId===binding.subjectId && units.some(hit=>{
      const {start:a,end:b}=hit.sourceRef.selector.coordinates;
      return a===start&&b===end&&hit.speakerId===speakerId&&!hit.reportedHolderId&&['assert','request','correct'].includes(hit.utteranceAct);
    }) && matching.every(hit=>hit.speakerId===speakerId&&!hit.reportedHolderId) && durableCue.test(qTrim) && !temporaryCue.test(qTrim) && !attributedCue.test(qTrim) && !/[「“"」”]/u.test(qTrim);
    // Delete operations always require explicit review; insert/update follow auto rules
    const auto = !type.identityFields && type.admission!=='review' && (!type.fields||Object.keys(type.fields).length===0||Object.values(candidate.fields??{}).every(v=>typeof v==='string'&&qTrim.includes(v))) && normalizedOp !== 'delete' && (durableDirective ? directDurable : (kind === 'inference' || (direct && (kind === 'observation' ||
      (speakerId === binding.subjectId && explicitPreference.test(qTrim))))));
    const alignedClaim = (kind === 'inference' || normalizedOp === 'delete') ? claim.trim() : chars.slice(start, end).join('').trim();
    return [{
      candidateId: `${chunk.jobId}:${index}`,
      op: normalizedOp,
      kind,
      ...(memoryType!==kind?{memoryType,fields:candidate.fields??{},...(type.identityFields?{slotIdentity:type.identityFields.map(k=>[k,candidate.fields[k]])}:{})}:{}),
      topic: topic.trim(),
      claim: alignedClaim,
      speakerId,
      observer: typeof observer === 'string' && observer.trim() ? observer.trim() : speakerId,
      observed: typeof observed === 'string' && observed.trim() ? observed.trim() : binding.subjectId,
      auto,
      ...(unit?.reportedHolderId ? { reportedHolderId: unit.reportedHolderId } : {}),
      evidence: { ...binding.source, selector: codepointSelector(chunk.start + start, chunk.start + end) },
    }];
  });
  if (shell.candidates.length && !candidates.length)
    throw issue('MODEL_EVIDENCE_INVALID', 'agent.extract', 'no candidate matched a sentence in the source passage');
  return candidates;
}

function recordFor(candidate, scope, version, id, promote = false) {
  const inference = candidate.kind === 'inference';
  const args = {
    topic: { kind: 'literal', value: candidate.topic },
    claim: { kind: 'literal', value: candidate.claim },
    ...(candidate.observer ? { observer: { kind: 'literal', value: candidate.observer } } : {}),
    ...(candidate.memoryType?{memory_type:{kind:'literal',value:candidate.memoryType},memory_fields:{kind:'literal',value:JSON.stringify(candidate.fields??{})}}:{}),
    ...(candidate.observed ? { observed: { kind: 'literal', value: candidate.observed } } : {}),
  };
  return { ref: { id, version }, subjectId: scope.subjectId, scope,
    world: promote ? 'actual' : inference ? 'hypothetical' : 'reported',
    sourceRefs: [candidate.evidence], valid: {}, commitSequence: 0,
    payload: { kind: 'statement', utteranceAct: promote ? 'assert' : inference ? 'hypothesize' : 'report',
      speakerId: candidate.speakerId, reportedHolderId: candidate.reportedHolderId,
      modality: promote ? 'fact' : candidate.kind, valid: {}, interpretationStatus: inference && !promote ? 'proposed' : 'resolved',
      expression: { kind: 'proposition', predicate: predicates[candidate.kind], arguments: args } } };
}

const groupId = (candidate, scope) => 'memory-' + safeName(JSON.stringify([
  scope.subjectId, scope.memoryScopeId, candidate.memoryType??candidate.kind, candidate.speakerId, candidate.slotIdentity?JSON.stringify(candidate.slotIdentity):topicKey(candidate.topic),
])).slice(0, 40);

function buildDraft(recordChanges, execution, id, expectedVersions, purpose, authorityRef = '') {
  return { draftId: id, actorId: execution.caller.instanceId, authorityRef, expectedVersions,
    sourceEvidence: recordChanges.flatMap(record => record.sourceRefs), recordChanges, relationChanges: [], purpose };
}

function existingMemoriesSummary(state, subjectId, scopeId, queryText = '', topK = 12) {
  const list = [];
  const qTerms = new Set(termFrequencies(queryText).tf.keys());
  for (const [id, versions] of state.recordVersions.entries()) {
    if (!id.startsWith('memory-') || state.deletedIds.has(id)) continue;
    const head = versions.at(-1);
    const rec = state.records.get(refKey({ id, version: head }));
    if (!rec || rec.subjectId !== subjectId || rec.scope?.memoryScopeId !== scopeId) continue;
    const args = rec.payload?.expression?.arguments;
    if (args?.topic?.value && args?.claim?.value) {
      let score = 0;
      if (qTerms.size) {
        const dTerms = termFrequencies(`${args.topic.value} ${args.claim.value}`).tf;
        for (const t of qTerms) if (dTerms.has(t)) score++;
      }
      list.push({ topic: args.topic.value, claim: args.claim.value, modality: rec.payload.modality,...(args.memory_type?.value?{memoryType:args.memory_type.value,fields:args.memory_fields?.value}:{}), _score: score });
    }
  }
  const ranked = qTerms.size
    ? [...list.filter(x => x._score > 0).sort((a, b) => b._score - a._score), ...list.filter(x => x._score === 0).slice(-4)]
    : list.slice(-topK);
  return ranked.slice(0, topK).map(({ _score, ...item }) => item);
}

export class MemoryAgent {
  constructor(store, profile, auth, runtime = new MemoryRuntime(),onModelUsage) {
    this.onModelUsage=onModelUsage;
    this.runtime = runtime;
    this.summaryStore=new SummaryStore(profile.dataRootAbs,{mode:profile.summaryCache??'disk'});
    this.store = store;
    this.profile = profile;
    this.auth = auth;
    this.pending = Promise.resolve();
  }

  async currentProfile() {
    const profile = await loadProfile(this.profile.file);
    if (profile.subjectId !== this.profile.subjectId || profile.instanceId !== this.profile.instanceId ||
        profile.dataRootAbs !== this.profile.dataRootAbs || profile.anchorPathAbs !== this.profile.anchorPathAbs)
      throw issue('AUTHORITY_REJECTED', 'agent.profile', 'profile identity changed, reopen memory');
    return profile;
  }

  enqueue(action) {
    const next = this.pending.then(action);
    this.pending = next.then(() => {}, () => {});
    return next;
  }

  status(scopeId) {
    const { subjectId } = this.profile;
    const active = this.store.policyFor(subjectId, scopeId);
    this.auth.context(this.store, { scopeId });
    if (active?.revoked) throw issue('SCOPE_MISMATCH', 'agent.status', 'scope is revoked');
    const jobs = [...this.store.state.agentJobs.values()].filter(job => job.subjectId === subjectId && job.scopeId === scopeId);
    return { configured: configured(this.profile, scopeId), completedChunks: jobs.length,
      candidates: jobs.flatMap(job => job.candidates.map(candidate => ({ ...candidate,
        review: this.store.state.agentReviews.get(candidate.candidateId) }))) };
  }

  // Plan the actual chunk identities against the fixed input cut; jobs are verified
  // against committed FileStore agentJobs, not model-reported completed counts.
  plan(scopeId,{sourceRef,throughSequence=this.store.state.sequence}={}){
    if(!configured(this.profile,scopeId))return [];
    return [...this.store.state.sources.values()].filter(b=>b.subjectId===this.profile.subjectId&&b.scopeId===scopeId&&b.recordedCommit<=throughSequence&&b.source.mediaType.startsWith('text/')&&(!sourceRef||refKey(b.result.ref)===refKey(sourceRef))&&!b.deletedBy&&this.store.state.bodies.has(refKey(b.result.ref))).flatMap(b=>chunksFor(b,this.store.state.bodies.get(refKey(b.result.ref))).filter(c=>!this.store.state.agentJobs.has(c.jobId)).map(c=>({id:c.jobId,sourceRef:b.result.ref})));
  }
  run(scopeId, options = {}) {
    return this.enqueue(() => this.process(scopeId, options));
  }

  async process(scopeId, { limit = 1, sourceRef, throughSequence, unitIds } = {}) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000)
      throw issue('ADMISSION_REJECTED', 'agent.run', 'limit must be an integer from 1 to 1000');
    let profile = await this.currentProfile();
    if (!configured(profile, scopeId)) return { status: 'disabled', completed: 0 };
    const records = this.store.state;
    const sources = [...records.sources.values()].filter(binding =>
      binding.subjectId === profile.subjectId && binding.scopeId === scopeId && binding.source.mediaType.startsWith('text/') &&
      (!sourceRef || refKey(binding.result.ref) === refKey(sourceRef)) && (throughSequence===undefined||binding.recordedCommit<=throughSequence) && !binding.deletedBy &&
      records.bodies.has(refKey(binding.result.ref)));
    const planned=unitIds===undefined?null:new Set(unitIds);
    let completed = 0,lastCommittedJob;
    for (const binding of sources) {
      const ref = binding.result.ref;
      const body = records.bodies.get(refKey(ref));
      const sourceRecord = records.records.get(refKey(ref));
      for (const chunk of chunksFor(binding, body)) {
        if ((planned&&!planned.has(chunk.jobId))||this.store.state.agentJobs.has(chunk.jobId)) continue;
        if (completed === limit) return { status: 'partial', completed,taskProgress:lastCommittedJob };
        profile = await this.currentProfile();
        const config = profile.memoryAgent;
        if (!configured(profile, scopeId)) return { status: 'disabled', completed };
        const execution = authorityFor(profile, this.auth.trust).context(this.store, { scopeId });
        this.store.validateScope(execution.authorizedScope, execution, 'agent.dispatch');
        this.store.assertWritable('agent.dispatch');
        if (!this.store.state.bodies.has(refKey(ref))) break;
        const generate=modelRouter(profile,this.store,this.auth,this.onModelUsage)('memoryAgent',[scopeId]);
        if(!generate)return {status:'disabled',completed};
        const existing = existingMemoriesSummary(this.store.state, profile.subjectId, scopeId, chunk.text, 12);
        const types=memoryTypes(profile.memoryTypes??{});
        const userPayload = existing.length ? { passage: chunk.text, existing_memories: existing } : { passage: chunk.text };
        userPayload.memory_types=types;
        userPayload.source_context={speaker_id:binding.identity?.speakerId??sourceRecord.payload.speakerId??'unknown',subject_id:profile.subjectId};
        const extractPrompt=this.runtime.contract('che.memory.extract/v4').instructions??contract.system;
        const validateExtract=r=>{const content=r.choices?.[0]?.message?.content;this.runtime.validate('che.memory.extract/v4','output',parseModelJSON(content));return evidenceCandidates(content,binding,sourceRecord,chunk,types);};
        const checkpointKey=JSON.stringify([chunk.jobId,profile.grantRef,execution.authorizedScope.policyVersion,userPayload]);
        let candidates;
        try {
          this.runtime.validate('che.memory.extract/v4','input',userPayload);
          const meter = this.runtime.budget('che.memory.extract/v4');
          const response = await meter.call({
            model: config.models?.[this.runtime.contract('che.memory.extract/v4').modelTier]??config.model,
            checkpointKey:checkpointKey+':extract',validateResponse:validateExtract,
            messages: [{ role: 'system', content: extractPrompt }, { role: 'user', content: JSON.stringify(userPayload) }],
            temperature: 0, response_format: { type: 'json_object' },
          }, generate);
          candidates = validateExtract(response);
          if(config.audit===true && candidates.length){
            const auditProfile=await this.currentProfile();
            if(!configured(auditProfile,scopeId)||JSON.stringify(auditProfile.memoryAgent)!==JSON.stringify(config))return {status:'configuration_changed',completed};
            const chars=Array.from(chunk.text);
            const auditInput={passage:chunk.text,source_context:userPayload.source_context,candidates:candidates.map((c,i)=>({id:i+1,kind:c.memoryType??c.kind,topic:c.topic,claim:c.claim,quote:chars.slice(c.evidence.selector.coordinates.start-chunk.start,c.evidence.selector.coordinates.end-chunk.start).join(''),op:c.op,observer:c.observer,observed:c.observed}))};
            const audited=await this.runtime.structured('che.memory.audit/v2',auditInput,generate,{metadata:{checkpointKey:checkpointKey+':audit'},validate(value){if(value.decisions.length!==candidates.length||new Set(value.decisions.map(d=>d.id)).size!==candidates.length||value.decisions.some(d=>d.id<1||d.id>candidates.length))throw issue('MODEL_OUTPUT_INVALID','agent.audit','audit must cover each candidate');return value;}});
            const decisions=new Map(audited.decisions.map(d=>[d.id,d.action]));
            if(decisions.size!==candidates.length||audited.decisions.length!==candidates.length||candidates.some((_,i)=>!decisions.has(i+1)))throw issue('MODEL_OUTPUT_INVALID','agent.audit','audit must cover each candidate exactly once');
            candidates=candidates.flatMap((c,i)=>decisions.get(i+1)==='drop'?[]:[{...c,auto:c.auto&&decisions.get(i+1)==='pass',audit:decisions.get(i+1)}]);
          }
        } catch (error) {
          return { status: 'retryable', completed, source: ref, error: error.code ?? error.name, ...(profile.ruleFallback===true?{ruleCandidates:previewRuleCandidates(chunk.text,binding).map(c=>({...c,evidence:{...c.evidence,start:c.evidence.start+chunk.start,end:c.evidence.end+chunk.start}}))}:{}) };
        }
        const current = await this.currentProfile();
        if (!configured(current, scopeId) || JSON.stringify(current.memoryAgent) !== JSON.stringify(config)||JSON.stringify(current.memoryTypes??{})!==JSON.stringify(profile.memoryTypes??{}))
          return { status: 'configuration_changed', completed };
        const commitContext = authorityFor(current, this.auth.trust).context(this.store, { scopeId });
        const result = await this.store.enqueue(() => this.accept(candidates, binding, chunk, commitContext));
        if (result.status === 'source_changed') continue;
        for(const c of candidates)if(c.ref&&c.status!=='awaiting_review')try{await this.summaryStore.save(c.ref,c.claim);}catch{ /* derived summary can be rebuilt; ledger commit is authoritative */ }
        completed++;lastCommittedJob=chunk.jobId;
      }
    }
    return { status: 'completed', completed };
  }

  async accept(candidates, binding, chunk, execution) {
    const state = this.store.state;
    const scope = execution.authorizedScope;
    if (state.bodies.get(refKey(binding.result.ref)) === undefined) return { status: 'source_changed' };
    const records = [];
    const expectedVersions = [];
    const touched = new Set();
    let hasExplicitUpdate = false;
    for (const candidate of candidates) {
      const id = groupId(candidate, scope);
      if (!candidate.auto || touched.has(id)) {
        candidate.status = 'awaiting_review';
        continue;
      }
      const versions = state.recordVersions.get(id) ?? [];
      const prior = versions.map(version => state.records.get(refKey({ id, version })))
        .find(record => record?.payload?.expression?.arguments?.claim?.value === candidate.claim);
      if (prior) {
        Object.assign(candidate, { status: 'already_recorded', ref: prior.ref });
        continue;
      }
      touched.add(id);
      const head = versions.at(-1) ?? 0;
      const record = recordFor(candidate, scope, head + 1, id);
      if (head) expectedVersions.push({ id, version: head });
      if (head && candidate.op === 'update') hasExplicitUpdate = true;
      records.push(record);
      Object.assign(candidate, {
        status: head
          ? (candidate.op === 'update' ? 'updated' : 'conflict_retained')
          : candidate.kind === 'inference' ? 'inference' : 'recorded',
        ref: record.ref,
      });
    }
    const draft = records.length
      ? buildDraft(records, execution, 'extract-' + chunk.jobId, expectedVersions, hasExplicitUpdate ? 'correct' : 'conflict')
      : undefined;
    const { sourceId, sourceVersion, mediaType } = binding.source;
    return this.store.commitAgentResult(draft, { agentResult: {
      jobId: chunk.jobId, subjectId: scope.subjectId, scopeId: scope.memoryScopeId,
      source: { sourceId, sourceVersion, mediaType }, sourceRecord: binding.result.ref, contractVersion: 'che.memory.extract/v4',
      candidates: candidates.map(({ auto, ...candidate }) => candidate),
    } }, execution);
  }

  decide(scopeId, candidateId, { action, expected } = {}) {
    return this.enqueue(() => this.store.enqueue(async () => {
      if (!ACTIONS.has(action)) throw issue('ADMISSION_REJECTED', 'agent.review', 'use retain, replace, promote, or dismiss');
      const execution = this.auth.context(this.store, { scopeId });
      this.store.checked(execution, execution.authorizedScope, 'agent.review', true);
      this.store.validateScope(execution.authorizedScope, execution, 'agent.review');
      const scope = execution.authorizedScope;
      const job = this.store.state.agentJobs.get(candidateId.split(':')[0]);
      const candidate = job?.subjectId === scope.subjectId && job.scopeId === scopeId && job.candidates.find(c => c.candidateId === candidateId);
      if (!candidate) throw issue('ADMISSION_REJECTED', 'agent.review', 'candidate is unavailable in this scope');
      const previous = this.store.state.agentReviews.get(candidateId);
      if (previous?.action === action) return previous;
      if (previous && !(previous.action === 'retain' && ['replace', 'promote'].includes(action)))
        throw issue('VERSION_CONFLICT', 'agent.review', 'candidate already has a recorded decision');
      const review = { candidateId, action, subjectId: scope.subjectId, scopeId, decidedAt: new Date().toISOString() };
      if (action === 'dismiss' || (action === 'retain' && candidate.ref))
        return this.store.commitAgentResult(undefined, { agentReview: review }, execution);
      const binding = this.store.state.sources.get(sourceKey(candidate.evidence, scope.subjectId, scopeId));
      if (!binding || !this.store.state.bodies.has(refKey(binding.result.ref)))
        throw issue('ADMISSION_REJECTED', 'agent.review', 'original evidence is unavailable');
      const id = groupId(candidate, scope);
      const head = this.store.state.recordVersions.get(id)?.at(-1) ?? 0;
      if (action === 'replace' || action === 'promote') {
        if (!expected || expected.id !== id || expected.version !== head)
          throw issue('VERSION_CONFLICT', 'agent.review', 'confirm the current target record and version', undefined, { ref: { id, version: head } });
      }
      const record = recordFor(candidate, scope, head + 1, id, action === 'promote');
      const draft = buildDraft([record], execution, 'review-' + candidateId + ':' + action, head ? [{ id, version: head }] : [],
        action === 'replace' ? 'correct' : 'conflict', 'local-review:' + candidateId);
      return this.store.commitAgentResult(draft, { agentReview: { ...review, ref: record.ref } }, execution);
    }));
  }
}
