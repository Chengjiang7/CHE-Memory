export type MemoryLevel = 'L0' | 'L1' | 'L2';
export type ImpressionKind = 'peer_card' | 'mental_model' | 'self_block';

export interface MemoryRef {
  id: string;
  version: number;
}

export interface CaptureEvent {
  key: string;
  text: string;
  version?: string;
  scopeId?: string;
  speakerId?: string;
  occurredAt?: string;
  timeZone?: string;
  conversation?: string;
  mediaType?: string;
}

export interface IngestOptions {
  scopeId?: string;
  ingress?: Record<string, unknown>;
  /** Defaults to true (non-blocking). Set false to run extraction/dreaming/vectors synchronously. */
  defer?: boolean;
}

export interface RecallNeed {
  rawQuestion: string;
  answerSlots: unknown[];
  hardConstraints: string[];
  claimedPremises: string[];
  softClues: string[];
  intent: 'exact' | 'relational' | 'experience' | 'method' | 'mixed';
  validAt?: string;
  additionalScopeIds?: string[];
  scope?: Record<string, unknown>;
  budget: {
    maxTokens: number;
    maxCandidates: number;
    graphVisits: number;
    deadlineMs: number;
  };
}

export interface RetrieveOptions {
  activityId?: string;
  autoActivity?: boolean;
  branchId?: string;
  worldId?: string;
  noteBranch?: string;
  activitySubjects?: string[];
  activityConditions?: string[];
  question: string;
  now?: string;
  queryMode?: 'known'|'reconstruct';
  throughSequence?: number;
  scopeId?: string;
  baseScope?: string;
  candidatesLimit?: number;
  rawOnly?: boolean;
  programmatic?: boolean;
  recent?: string[];
  /** Optional trusted callback overriding the profile-authorized retrieval model. */
  chat?: (request: Record<string, unknown>) => Promise<Record<string, unknown>>;
  semantic?: boolean;
  reconstructionPath?: 'live'|'precomputed';
  ranking?: {mode?:'legacy'|'weighted';weights?:Record<string,number>;graphDepth?:number;parallelQueries?:number;sceneActivation?:boolean;temporalIndex?:boolean;stateCandidates?:boolean;focusedPassages?:boolean;longTextIndex?:boolean;hooks?:boolean;deliveryMode?:'snippets'|'hooks';hookBudgetBytes?:number};
  rerank?: boolean;
  /** Exact delivery keys from prior authorized retrievals, only within the current host context. */
  seenDeliveryKeys?: string[];
  reconstructionChat?: (request: Record<string, unknown>) => Promise<Record<string, unknown>>;
  maxRounds?: number;
  /** Total model-call budget for retrieval; actual usage or conservative UTF-8 estimate. */
  tokenBudget?: number;
  autoFastPath?: boolean;
  flushPending?: boolean;
  level?: MemoryLevel;
  maxBytes?: number;
  threadId?: string;
  signal?: AbortSignal;
}

export interface ReconstructResult {
  level: MemoryLevel;
  snippets: string[];
  entries: Record<string, unknown>[];
  bytes: number;
  truncated: boolean;
}

export interface RetrieveResult {
  retrievalEngine?: 'champion' | 'lite';
  champion?: Record<string,unknown>;
  knowledge?: Record<string,unknown>;
  deliveryCoverage?: Record<string,unknown>;
  snippets: string[];
  reconstructed: ReconstructResult;
  usedTurns: number[];
  assessment: string;
  queries: string[];
  materialCounts: Record<string, { candidates: number; delivered: number }>;
  materials: Array<{ kind: string; sources: Record<string, unknown>[]; sourceSpan?:[number,number]; spanUnit?:'utf16'; incomplete?:boolean }>;
  semanticStatus: string;
  reconstructionPath: 'live'|'precomputed';
  precomputedHits: number;
  semanticPrecomputedHits: number;
  lazySummaryHits: number;
  rerankStatus: string;
  rerankCalls: number;
  deliveryKeys: string[];
  suppressedDeliveryCount: number;
  hooks?: Array<Record<string, unknown>>;
  deliveryMode?: 'snippets'|'hooks';
  hookBytes?: number;
  structuredCandidates?: Array<Record<string, unknown>>;
  retrievalMode: 'raw' | 'agentic' | 'programmatic';
  graphSteps: number;
  stoppedBy: string;
  tokensUsed: number;
  modelCalls: number;
  graphTrace: Array<{ node: string; next: string; step: number; elapsedMs: number }>;
}

export interface ImpressionEntry {
  id: string;
  kind: ImpressionKind;
  topic: string;
  observer: string;
  observed: string;
  summary: string;
  links: string[];
  sourceRefs: Record<string, unknown>[];
  readOnly: boolean;
  version: number;
  updatedAt: string;
}

export interface ImpressionUpsertInput {
  id?: string;
  kind?: ImpressionKind;
  topic?: string;
  observer?: string;
  observed?: string;
  summary: string;
  links?: string[];
  readOnly?: boolean;
  sourceRefs?: Record<string, unknown>[];
  expectedVersion?: number;
}

export interface MindToolkit {
  definitions: Array<{
    type: 'function';
    function: {
      name: string;
      description: string;
      parameters: Record<string, unknown>;
    };
  }>;
  execute(name: string, args?: Record<string, unknown>): Promise<unknown>;
}

export interface MemoryPluginSession {
  ingest(input: Record<string, unknown>, options?: IngestOptions): Promise<Record<string, unknown>>;
  capture(event: CaptureEvent, options?: { defer?: boolean }): Promise<Record<string, unknown>>;
  apply(draft: Record<string, unknown>, options?: { scopeId?: string }): Promise<Record<string, unknown>>;
  recall(need: RecallNeed, options?: { scopeId?: string }): Promise<Record<string, unknown>>;
  open(request: Record<string, unknown>, options?: { scopeId?: string }): Promise<Record<string, unknown>>;
  retrieve(options: RetrieveOptions): Promise<RetrieveResult>;
  /** Host-owner confirmed topic operation, with optimistic catalog cut. */
  confirmSemanticIdentityCandidate(input:{id:string;eventId:string;cut:number;reason:string},options?:{scopeId?:string}):Promise<Record<string,unknown>>;
  recordSemanticIdentity(input:{eventId:string;cut:number;reason:string;operation:{surface:string;identities:{id:string;label:string;members:string[]}[]}},options?:{scopeId?:string}):Promise<Record<string,unknown>>;
  queryKnowledge(options?:{catalog?:'semantic'|'cognitive';queryMode?:'known'|'reconstruct';objectKind?:string;objectId?:string;claimId?:string;speaker?:string;validAt?:string;onlyPending?:boolean;offset?:number;scopeId?:string;branchId?:string;throughSequence?:number;worldId?:string;noteBranch?:string;now?:string;operation?:'resolve'|'lookup'|'query'|'expand'|'traverse'|'history'|'search'|'open'|'aggregate'|'members';kind?:string;query?:string;id?:string;depth?:number;cursor?:string;limit?:number;maxBytes?:number;fragmentRows?:boolean;publicOnly?:boolean}):Promise<Record<string,unknown>>;
  saveActivityWorkspace(input:{id:string;sourceRefs:{sourceId:string;sourceVersion:string}[];ttlMs?:number;expectedRevision?:number},options?:{scopeId?:string}):Promise<Record<string,unknown>>;
  readActivityWorkspace(options:{id:string;scopeId?:string;now?:string}):Promise<Record<string,unknown>>;
  recordSemanticOrganization(input:{eventId:string;cut:number;reason:string;operation:Record<string,unknown>},options?:{scopeId?:string}):Promise<Record<string,unknown>>;
  recordSemanticTopic(input:{eventId:string;cut:number;reason:string;operation:Record<string,unknown>},options?:{scopeId?:string}):Promise<Record<string,unknown>>;
  /** Owner-only evidence snapshot for an external quality evaluator; contains private original text. */
  recallSemanticAuditSnapshot(options?:{scopeId?:string;now?:string;throughSequence?:number;queryMode?:'known'|'reconstruct'}):Promise<Record<string,unknown>>;
  /** Trusted host-only bounded semantic catalog at one current authorized snapshot. */
  recallSemanticPage(options?:{scopeId?:string;now?:string;throughSequence?:number;queryMode?:'known'|'reconstruct';kind?:'objects'|'entities'|'accounts'|'links'|'topics'|'groups'|'experiences'|'identityCandidates'|'identityReviews'|'relationCandidates'|'states'|'aliases'|'possibleAliases'|'situations'|'noteBranches'|'noteVersions';query?:string;limit?:number;maxBytes?:number;cursor?:string;fragmentRows?:boolean}):Promise<{status:string;items:Array<Record<string,unknown>>;readRevision:number;now:string;coverage:Record<string,unknown>;bytes:number;truncated:boolean;nextCursor:string|null;warnings:Array<Record<string,unknown>>}>;
  recallObjects(options?: {scopeId?:string;query?:string;objectId?:string;kind?:string;now?:string;validAt?:string;onlyPending?:boolean;throughSequence?:number;limit?:number;offset?:number}): Promise<{objects:Array<Record<string,unknown>>;coverage:Record<string,unknown>}>;
  /** Trusted host-only authorized derived catalog snapshot. */
  recallObjectSnapshot(options?: {scopeId?:string;now?:string;throughSequence?:number}): Promise<{objects:Array<Record<string,unknown>>;coverage:Record<string,unknown>}>;
  recallClaims(options?: {scopeId?:string;query?:string;objectId?:string;claimId?:string;speaker?:string;now?:string;throughSequence?:number;limit?:number;offset?:number}): Promise<{claims:Array<Record<string,unknown>>;coverage:Record<string,unknown>}>;
  recallCollection(options?: {scopeId?:string;query?:string;kind?:string;now?:string;validAt?:string;throughSequence?:number;limit?:number;offset?:number}): Promise<{items:Array<Record<string,unknown>>;coverage:Record<string,unknown>}>;
  /** Host-owner observation/review; not a model tool. */
  recordCognitionEvent(input: {eventId:string;kind:'identity_review'|'intent_presented'|'intent_defer'|'claim_review'|'source_presented';sourceId?:string;sourceVersion?:string;start?:number;end?:number;quote?:string;day?:string;cut:number;reason:string;at?:string;revision?:string;fromRevision?:string;toRevision?:string;linkKind?:'merge'|'split'|'relate'|'replacement_proposal';decision?:'accept'|'reject'|'contest'|'retain';claimId?:string;until?:string}, options?:{scopeId?:string}):Promise<Record<string,unknown>>;
  recallPresentationSnapshot(options:{scopeId?:string;now:string;throughSequence?:number}):Promise<{cut:number;keys:string[]}>;
  prepareSummary(scopeId: string, sourceRef: MemoryRef): Promise<Record<string, unknown>>;
  previewRules(sourceRef: MemoryRef, options?: {scopeId?: string}): Promise<{status:string;candidates:Array<Record<string,unknown>>}>;
  reconstruct(entries: Record<string, unknown>[], options?: { level?: MemoryLevel; maxBytes?: number }): ReconstructResult;
  flushPending(): Promise<Array<{ id: string; kind: string; status: string; output?: unknown; error?: string }>>;
  impressions: {
    list(scopeId?: string, filter?: { kind?: ImpressionKind; observer?: string; observed?: string }): Promise<ImpressionEntry[]>;
    upsert(entry: ImpressionUpsertInput, scopeId?: string): Promise<ImpressionEntry>;
    query(queryText: string, scopeId?: string, limit?: number): Promise<ImpressionEntry[]>;
    history(id?: string, scopeId?: string): Promise<ImpressionEntry[]>;
    rebuild(scopeId?: string): Promise<{ entries: ImpressionEntry[] }>;
  };
  queue: {
    enqueue(kind: 'extract' | 'dreaming' | 'vectors' | 'summary' | 'knowledge-maintenance', payload?: Record<string, unknown>, options?: { idempotencyKey?: string }): Promise<Record<string, unknown>>;
    /** Explicitly replay capture scheduling from a fixed authoritative source cut. */
    reconcileCaptures(options?: {scopeId?:string;limit?:number;cursor?:{scopeId:string;stamp:string;cut:number;sequence:number;ref:string}}): Promise<{status:'partial'|'completed';cut:number;scanned:number;queued:string[];nextCursor:{scopeId:string;stamp:string;cut:number;sequence:number;ref:string}|null}>;
    reconcileObligations(options?: {scopeId?:string;limit?:number}): Promise<{status:'partial'|'completed';cut:number;scanned:number;queued?:string[]}>;
    reconcileCognition(options?: {scopeId?:string}): Promise<{status:string;discovered:number;queued:string[]}>;
    reconcileMaintenance(options?: {scopeId?:string}): Promise<{status:string;queued:string[]}>;
    generationProgress():Promise<{schema:string;unit:string;generations:Record<string,unknown>[]}>;
    pending(): Promise<Record<string, unknown>[]>;
    progress(): Promise<QueueProgress>;
    list(): Promise<Record<string,unknown>[]>;
    retry(id:string): Promise<Record<string,unknown>>;
    drain(options?: { maxTasks?: number; signal?: AbortSignal; onProgress?: (snapshot: QueueProgress) => void | Promise<void> }): Promise<Array<{ id: string; kind: string; status: string }>>;
  };
  modelUsage(): Promise<Record<string,unknown>>;
  prompts: {
    get(key: string): Record<string, unknown>;
    list(): Array<{ key: string; id: string; version: string; modelTier: string }>;
    register(contract: Record<string, unknown>): string;
  };
  mindTools(scopeId?: string, options?: {extended?:boolean;cooperative?:boolean}): MindToolkit;
  runAgent(scopeId?: string, options?: { limit?: number; sourceRef?: MemoryRef }): Promise<Record<string, unknown>>;
  agentStatus(scopeId?: string): Promise<Record<string, unknown>>;
  review(candidateId: string, options: { scopeId?: string; action: 'retain' | 'replace' | 'promote' | 'dismiss'; expected?: MemoryRef }): Promise<Record<string, unknown>>;
  dreaming(scopeId?: string, options?: { mode?: 'daily' | 'deep'; force?: boolean; maxBatches?: number; valueDriven?: boolean; now?: string; signal?: AbortSignal }): Promise<Record<string, unknown>>;
  maintainKnowledge(options?:{scopeId?:string;limit?:number}):Promise<Record<string,unknown>>;
  refreshVectors(scopeId?: string, limit?: number): Promise<Record<string, unknown>>;
  cleanupOriginal(target: Record<string, unknown>, options?: { scopeId?: string; requestId?: string; expectedVersions?: MemoryRef[] }): Promise<Record<string, unknown>>;
  startBackground(options?: { intervalMs?: number; maxTasks?: number }): void;
  stopBackground(): Promise<void>;
  backgroundStatus(): { running: boolean; busy: boolean; lastError?: string };
  close(): Promise<void>;
}

export function openMemoryPlugin(profilePath: string): Promise<Readonly<MemoryPluginSession>>;
export function openSession(profile: Record<string, unknown>, options?: Record<string, unknown>): Promise<{
  store: Record<string, unknown>;
  auth: Record<string, unknown>;
  session: MemoryPluginSession;
  impressions: Record<string, unknown>;
  retriever: Record<string, unknown>;
  checkpointer: Record<string, unknown>;
}>;

export interface ProgressCounts { completed:number; pending:number; running:number; failed:number; total:number; settled:number; completion:number|null; status:"running"|"pending"|"blocked"|"completed"|"idle"; }
export interface QueueProgress extends ProgressCounts { schema:"che.memory.progress/v1"; unit:"admitted_task"; dynamicTotal:true; updatedAt:string|null; scopes:Array<ProgressCounts & {scopeId:string|null; kinds:Array<ProgressCounts & {kind:string}>}>; }
