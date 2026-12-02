// [V6 ARCH-NOTE] 百科输出结构和证据校验，复用部分共享不变量。通过表示导出符合所检查的合同，不表示推断语义正确或全局不变量全部覆盖。
// F4-B3/B4 (DREAM-D06): verify and diff an encyclopedia export directory. Pure code over the exported files only -- no
// model, no ledger, no network. verifyExport() checks ids, link targets, evidence range, recomputable counts, one
import fs from 'node:fs/promises';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {organizationInvariants} from './structure-invariants.mjs';
import {exportCounts} from './encyclopedia.mjs';

const MANIFEST = '_data/manifest.json';
const sha256 = text => createHash('sha256').update(text).digest('hex');
const arr = v => (Array.isArray(v) ? v : []);

/** Read an export directory into Map(posix relative path -> utf8 text), sorted by path. */
export async function readExportDir(dir) {
  const out = new Map();
  if (!(await fs.lstat(dir)).isDirectory()) throw new Error('export root must be a directory (not a symbolic link)');
  const walk = async rel => {
    for (const d of (await fs.readdir(path.join(dir, rel), {withFileTypes: true})).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      const r = rel ? `${rel}/${d.name}` : d.name;
      if (d.isDirectory()) await walk(r); else if (d.isFile()) out.set(r, await fs.readFile(path.join(dir, r), 'utf8'));
      else throw new Error('export contains a non-regular entry');
    }
  };
  await walk('');
  return out;
}

const RESERVED = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(\..*)?$/iu;
/** Windows path safety of export-relative paths: illegal characters, reserved device names, trailing dot/space, segment
 *  and total length (UTF-16 units; the export root itself needs headroom under MAX_PATH 260), case-insensitive collisions. */
export function windowsPathIssues(paths, {maxSegment = 120, maxTotal = 180} = {}) {
  const issues = [], seen = new Map();
  for (const p of paths) {
    const segs = String(p).split('/');
    if (p.length > maxTotal) issues.push({path: p, problem: 'path too long'});
    for (const s of segs) {
      if (!s || s === '.' || s === '..') issues.push({path: p, problem: 'empty or relative segment'});
      else {
        if (/[<>:"\\|?*\u0000-\u001f]/u.test(s)) issues.push({path: p, problem: 'illegal character'});
        if (RESERVED.test(s)) issues.push({path: p, problem: 'reserved name'});
        if (/[. ]$/u.test(s)) issues.push({path: p, problem: 'trailing dot or space'});
        if (s.length > maxSegment) issues.push({path: p, problem: 'segment too long'});
      }
    }
    const key = String(p).normalize('NFC').toLowerCase();
    if (seen.has(key)) issues.push({path: p, problem: `case collision with ${seen.get(key)}`}); else seen.set(key, p);
  }
  return issues;
}

function parseJsonl(text, name, issues) {
  const out = [];
  String(text ?? '').split('\n').forEach((l, i) => { if (!l.trim()) return; try { const row = JSON.parse(l); if (!row || typeof row !== 'object' || Array.isArray(row)) throw new Error('record must be an object'); out.push(row); } catch { issues.push({file: name, line: i + 1, problem: 'invalid record'}); } });
  return out;
}

/** Verify an export (Map path -> text). `secrets` ({texts, names}) is optional host knowledge used only to detect leaks. */
export function verifyExport(files) {
  const checks = {};
  const check = (name, issues) => { checks[name] = {ok: !issues.length, issues: issues.slice(0, 50), count: issues.length}; };
  const parse = [];
  let manifest = null;
  try { manifest = JSON.parse(files.get(MANIFEST) ?? 'null'); } catch { parse.push({file: MANIFEST, problem: 'invalid json'}); }
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) { parse.push({file: MANIFEST, problem: 'missing or invalid manifest'}); manifest = {}; }
  const objects = parseJsonl(files.get('_data/objects.jsonl'), '_data/objects.jsonl', parse);
  const relations = parseJsonl(files.get('_data/relations.jsonl'), '_data/relations.jsonl', parse);
  const unresolved = parseJsonl(files.get('_data/unresolved.jsonl'), '_data/unresolved.jsonl', parse);
  for (const f of ['_data/objects.jsonl', '_data/relations.jsonl', '_data/unresolved.jsonl']) if (!files.has(f)) parse.push({file: f, problem: 'missing'});
  const topics=files.has('_data/topics.jsonl')?parseJsonl(files.get('_data/topics.jsonl'),'_data/topics.jsonl',parse):[];
  const groups=files.has('_data/groups.jsonl')?parseJsonl(files.get('_data/groups.jsonl'),'_data/groups.jsonl',parse):[];
  const experiences=files.has('_data/experiences.jsonl')?parseJsonl(files.get('_data/experiences.jsonl'),'_data/experiences.jsonl',parse):[];
  const relationCandidates=files.has('_data/relation-candidates.jsonl')?parseJsonl(files.get('_data/relation-candidates.jsonl'),'_data/relation-candidates.jsonl',parse):[];
  const noteBranches=parseJsonl(files.get('_data/note-branches.jsonl'),'_data/note-branches.jsonl',parse),noteVersions=parseJsonl(files.get('_data/note-versions.jsonl'),'_data/note-versions.jsonl',parse);
  check('parse', parse);
  manifest ??= {};
  const pages = [...files].filter(([p]) => p.endsWith('.md'));
  const byId = new Map(objects.filter(o => o && typeof o.id === 'string').map(o => [o.id, o]));

  // ids
  const ids = [];
  for (const [name, list] of [['objects', objects], ['relations', relations], ['unresolved', unresolved], ['groups', groups], ['topics',topics],['experiences',experiences],['relationCandidates',relationCandidates],['noteBranches',noteBranches],['noteVersions',noteVersions]]) {
    const seen = new Set();
    for (const r of list) {
      if (!r || typeof r.id !== 'string' || !r.id) { ids.push({file: name, problem: 'missing id'}); continue; }
      if (seen.has(r.id)) ids.push({file: name, id: r.id, problem: 'duplicate id'}); seen.add(r.id);
    }
  }
  check('ids', ids);

  // targets: relation endpoints, record homes, wiki links / embeds and their block ids
  const targets = [];
  for (const r of relations) {
    if (r?.invisible === true) continue;
    if (!byId.has(r?.to)) targets.push({relation: r?.id, target: r?.to, problem: 'missing target'});
    if (r?.type !== 'state' && !byId.has(r?.from)) targets.push({relation: r?.id, target: r?.from, problem: 'missing source'});
  }
  for (const u of unresolved) for (const id of arr(u?.objectIds)) if (!byId.has(id)) targets.push({unresolved: u?.id, target: id, problem: 'missing target'});
  const blocks = new Map(pages.map(([p, text]) => [p, new Set([...text.matchAll(/ \^([\w-]+)$/gmu)].map(m => m[1]))]));
  for (const o of objects) if (o && (!blocks.has(o.home) || !blocks.get(o.home).has(o.id))) targets.push({object: o.id, target: o.home, problem: 'home page or block missing'});
  for (const [p, text] of pages) {
    for (const m of text.matchAll(/!?\[\[([^\]|#]+)(?:#\^([\w-]+))?(?:\|[^\]]*)?\]\]/gu)) {
      const file = `${m[1]}.md`;
      if (!files.has(file)) targets.push({page: p, link: m[1], problem: 'missing page'});
      else if (m[2] && !blocks.get(file)?.has(m[2])) targets.push({page: p, link: `${m[1]}#^${m[2]}`, problem: 'missing block'});
    }
  }
  const relById=new Map(relations.map(r=>[r?.id,r]));
  const topicById=new Map(topics.map(t=>[t?.id,t]));
  for(const t of topics){
    if(!t||!Array.isArray(t.members)||new Set(t.members).size!==t.members.length||!['active','inactive','merged','split'].includes(t.status))targets.push({topic:t?.id,problem:'invalid topic'});
    for(const id of [...arr(t?.members),...arr(t?.anchors)])if(!byId.has(id))targets.push({topic:t?.id,target:id,problem:'invalid topic member'});
    for(const id of [t?.parent,t?.redirect,...arr(t?.related),...arr(t?.children),...arr(t?.splitInto)].filter(Boolean))if(!topicById.has(id))targets.push({topic:t?.id,target:id,problem:'invalid topic reference'});
    for(const field of ['parent','redirect']){const seen=new Set([t?.id]);let id=t?.[field];while(id){if(seen.has(id)){targets.push({topic:t?.id,problem:`${field} cycle`});break;}seen.add(id);id=topicById.get(id)?.[field];}}
  }
  for(const g of groups){const members=arr(g?.members);if(members.length<2||new Set(members).size!==members.length)targets.push({group:g?.id,problem:'invalid member set'});for(const id of members)if(!byId.has(id))targets.push({group:g?.id,target:id,problem:'invalid member'});for(const l of arr(g?.relationRefs))if(!members.includes(l?.from)||!members.includes(l?.to)||!relById.has(l?.id))targets.push({group:g?.id,relation:l?.id,problem:'invalid relation reference'});}
  const groupIds=new Set(groups.map(g=>g.id));for(const g of groups)for(const id of [g.redirect,...arr(g.splitInto)].filter(Boolean))if(!groupIds.has(id))targets.push({group:g.id,target:id,problem:'missing group lifecycle target'});
  for(const e of experiences){if(e.nature!=='inference'||!e.retainedAfterCleanup&&arr(e.members).length<2)targets.push({experience:e.id,problem:'invalid inference'});for(const id of [...arr(e.members),...arr(e.counterexamples)])if(!byId.has(id))targets.push({experience:e.id,target:id,problem:'invalid experience member'});}
  for(const r of relationCandidates){if(!['pending','confirmed','rejected'].includes(r.status)||r.nature!=='inference'||r.from===r.to||!arr(r.support).length)targets.push({relationCandidate:r.id,problem:'invalid relation candidate'});for(const id of [r.from,r.to,...arr(r.support)])if(!byId.has(id))targets.push({relationCandidate:r.id,target:id,problem:'invalid candidate evidence'});}
  for(const o of objects)if(o.noteContext&&(!/^[-_A-Za-z0-9]{1,80}$/.test(o.noteContext.world)||!/^[-_A-Za-z0-9]{1,80}$/.test(o.noteContext.branch)||!['proposal','decision','deliverable','canon','candidate_plot','theory','observation'].includes(o.noteContext.role)))targets.push({id:o.id,problem:'invalid note context'});
  targets.push(...organizationInvariants({objects,relations,topics,groups,experiences,relationCandidates,noteBranches,noteVersions}).map(x=>({id:x.id,problem:x.kind})));
  check('targets', targets);

  // evidence range
  const evidence = [], last = manifest?.snapshot?.lastVisibleTurn;
  if (!Number.isSafeInteger(last)) evidence.push({problem: 'manifest has no visible range (snapshot.lastVisibleTurn)'});
  else {
    const inRange = n => Number.isSafeInteger(n) && n >= 1 && n <= last;
    for(const v of [...noteBranches,...noteVersions])for(const n of arr(v.turns))if(!inRange(n))evidence.push({id:v.id,turn:n,problem:'branch evidence outside visible range'});
    for(const t of topics)for(const n of arr(t?.turns))if(!inRange(n))evidence.push({id:t?.id,turn:n,problem:'topic evidence outside visible range'});
    for(const g of groups)for(const n of arr(g?.turns))if(!inRange(n))evidence.push({id:g?.id,turn:n,problem:'group evidence outside visible range'});
    for(const e of experiences)for(const n of arr(e.turns))if(!inRange(n))evidence.push({id:e.id,turn:n,problem:'experience evidence outside visible range'});
    for(const r of relationCandidates)for(const n of arr(r.turns))if(!inRange(n))evidence.push({id:r.id,turn:n,problem:'candidate evidence outside visible range'});
    for (const r of [...objects, ...relations]) {
      const ev = r?.evidence;
      if (!ev || !Array.isArray(ev.turns) || !ev.turns.length) { evidence.push({id: r?.id, problem: 'missing evidence turns'}); continue; }
      if (ev.quoteTurn != null && !ev.turns.includes(ev.quoteTurn)) evidence.push({id:r.id, problem:'quoteTurn is not in evidence turns'});
      for (const n of [...arr(ev.turns), ...(ev.quoteTurn === null || ev.quoteTurn === undefined ? [] : [ev.quoteTurn])]) if (!inRange(n)) evidence.push({id: r.id, turn: n, problem: `evidence outside 1..${last}`});
    }
  }
  check('evidence', evidence);

  // counts
  const counts = [], recomputed = exportCounts(objects, relations, unresolved, [...files.keys()].filter(p => p !== MANIFEST));
  for (const k of ['counts', 'countsByKind', 'unresolvedCounts']) if (JSON.stringify(recomputed[k]) !== JSON.stringify(manifest[k] ?? null)) counts.push({field: k, manifest: manifest[k] ?? null, recomputed: recomputed[k]});
  check('counts', counts);

  // one canonical body per object (the timeline home); every other page references it
  const bodies = [], lineObj = l => / \^([\w-]+)$/u.exec(l)?.[1] ?? null;
  for (const o of objects) {
    if (!o || typeof o.text !== 'string' || !o.text) continue;
    const own = [], extra = [];
    for (const [p, text] of pages) for (const l of text.split('\n')) {
      // A navigation label can contain an entire short object body (e.g. an identity label "同事").
      // Non-home rows may reference the home; only literal prose outside their links is a duplicate.
      const prose=p===o.home?l:l.replace(/!?\[\[[^\]\r\n]*\]\]/gu,'');
      if (!prose.includes(o.text)) continue;
      const id = lineObj(l);
      if (id === o.id) own.push(p);
      else if (l.includes(`#^${o.id}`) && !(byId.get(id)?.text ?? '').includes(o.text)) extra.push(p);
    }
    if (own.length !== 1 || own[0] !== o.home) bodies.push({object: o.id, problem: own.length ? `body on ${own.length} line(s): ${[...new Set(own)].join(', ')}` : 'body missing from its home'});
    for (const p of extra) bodies.push({object: o.id, page: p, problem: 'body repeated next to a reference'});
  }
  check('singleBody', bodies);

  // file hashes
  const hashes = [], listed = manifest?.fileHashes && typeof manifest.fileHashes === 'object' ? manifest.fileHashes : {};
  for (const [p, text] of files) { if (p === MANIFEST) continue; if (!Object.hasOwn(listed, p)) hashes.push({file: p, problem: 'not listed'}); else if (listed[p] !== sha256(text)) hashes.push({file: p, problem: 'hash mismatch'}); }
  for (const p of Object.keys(listed)) if (!files.has(p)) hashes.push({file: p, problem: 'listed but missing'});
  check('hashes', hashes);


  check('windowsPaths', windowsPathIssues([...files.keys()]));
  const failed = Object.entries(checks).filter(([, c]) => !c.ok).map(([k]) => k);
  return {ok: !failed.length, failed, exportMode: manifest.exportMode ?? null, snapshot: manifest.snapshot ?? null, checks};
}

/** Two exports are semantically identical when every file but the manifest is byte-equal and the manifests differ only
 *  in generation-time metadata (generatedAt). */
export function semanticallyEqual(a, b) {
  const strip = files => { const m = JSON.parse(files.get(MANIFEST) ?? '{}'); delete m.generatedAt; return JSON.stringify(m); };
  const others = files => [...files].filter(([p]) => p !== MANIFEST);
  return JSON.stringify(others(a)) === JSON.stringify(others(b)) && strip(a) === strip(b);
}

/** Diff two exports (A = older, B = newer) from their manifests and jsonl files. */
export function diffExports(a, b) {
  const load = files => {
    const verification = verifyExport(files);
    if (!verification.ok) throw new Error(`invalid export: ${verification.failed.join(', ')}`);
    const issues = [];
    const manifest = JSON.parse(files.get(MANIFEST) ?? 'null');
    if (!manifest) throw new Error('export has no _data/manifest.json');
    const byIdOf = name => new Map(parseJsonl(files.get(name)??'', name, issues).filter(r => typeof r?.id === 'string').map(r => [r.id, r]));
    return {manifest, objects: byIdOf('_data/objects.jsonl'), relations: byIdOf('_data/relations.jsonl'), unresolved: byIdOf('_data/unresolved.jsonl'),topics:byIdOf('_data/topics.jsonl'),groups:byIdOf('_data/groups.jsonl'),experiences:byIdOf('_data/experiences.jsonl'),relationCandidates:byIdOf('_data/relation-candidates.jsonl'),noteBranches:byIdOf('_data/note-branches.jsonl'),noteVersions:byIdOf('_data/note-versions.jsonl')};
  };
  const A = load(a), B = load(b);
  const added = (x, y) => [...y.keys()].filter(k => !x.has(k));
  const sig = r => JSON.stringify(r);
  const revised = [...B.objects.values()].filter(o => A.objects.has(o.id) && sig(A.objects.get(o.id)) !== sig(o))
    .map(o => ({id: o.id, from: A.objects.get(o.id).revision ?? null, to: o.revision ?? null}));
  const relChanged = [...B.relations.values()].filter(r => A.relations.has(r.id) && sig(A.relations.get(r.id)) !== sig(r)).map(r => r.id);
  const diff=(x,y)=>({added:added(x,y),removed:added(y,x),changed:[...y.values()].filter(r=>x.has(r.id)&&sig(x.get(r.id))!==sig(r)).map(r=>r.id)});
  const covA = A.manifest.coverage ?? {}, covB = B.manifest.coverage ?? {};
  const statuses = [...new Set([...Object.keys(covA.byStatus ?? {}), ...Object.keys(covB.byStatus ?? {})])].sort();
  const byStatusDelta = Object.fromEntries(statuses.map(s => [s, (covB.byStatus?.[s] ?? 0) - (covA.byStatus?.[s] ?? 0)]).filter(([, d]) => d));
  return {
    from: {sequence: A.manifest.snapshot?.sequence ?? null, lastVisibleTurn: A.manifest.snapshot?.lastVisibleTurn ?? null, exportMode: A.manifest.exportMode ?? null},
    to: {sequence: B.manifest.snapshot?.sequence ?? null, lastVisibleTurn: B.manifest.snapshot?.lastVisibleTurn ?? null, exportMode: B.manifest.exportMode ?? null},
    objects: {added: added(A.objects, B.objects), removed: added(B.objects, A.objects), revised},
    relations: {added: added(A.relations, B.relations), removed: added(B.relations, A.relations), changed: relChanged},
    topics:diff(A.topics,B.topics),groups:diff(A.groups,B.groups),experiences:diff(A.experiences,B.experiences),relationCandidates:diff(A.relationCandidates,B.relationCandidates),
    ...(A.noteBranches.size||B.noteBranches.size||A.noteVersions.size||B.noteVersions.size?{noteBranches:diff(A.noteBranches,B.noteBranches),noteVersions:diff(A.noteVersions,B.noteVersions)}:{}),
    unresolved: {resolved: added(B.unresolved, A.unresolved), added: added(A.unresolved, B.unresolved)},
    coverage: {changed: JSON.stringify(covA) !== JSON.stringify(covB), windows: {from: covA.windows ?? 0, to: covB.windows ?? 0}, uncoveredTurns: {from: covA.uncoveredTurns ?? 0, to: covB.uncoveredTurns ?? 0}, byStatusDelta},
  };
}
