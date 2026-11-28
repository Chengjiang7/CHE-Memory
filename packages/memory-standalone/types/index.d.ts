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
  question: string;
  now?: string;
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
  ranking?: {mode?:'legacy'|'weighted';weights?:Record<string,number>;graphDepth?:number;parallelQueries?:number;temporalIndex?:boolean;stateCandidates?:boolean;focusedPassages?:boolean;longTextIndex?:boolean;hooks?:boolean;deliveryMode?:'snippets'|'hooks';hookBudgetBytes?:number};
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
  snippets: string[];
  reconstructed: ReconstructResult;
  usedTurns: number[];
  assessment: string;
  queries: string[];
  materialCounts: Record<string, { candidates: number; delivered: number }>;
  materials: Array<{ kind: string; sources: Record<string, unknown>[] }>;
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
    importLegacy(scopeId?: string): Promise<{ imported: number; errors?: string[] }>;
  };
  queue: {
    enqueue(kind: 'extract' | 'dreaming' | 'vectors' | 'summary', payload?: Record<string, unknown>, options?: { idempotencyKey?: string }): Promise<Record<string, unknown>>;
    pending(): Promise<Record<string, unknown>[]>;
    list(): Promise<Record<string,unknown>[]>;
    retry(id:string): Promise<Record<string,unknown>>;
    drain(options?: { maxTasks?: number }): Promise<Array<{ id: string; kind: string; status: string }>>;
  };
  modelUsage(): Promise<Record<string,unknown>>;
  prompts: {
    get(key: string): Record<string, unknown>;
    list(): Array<{ key: string; id: string; version: string; modelTier: string }>;
    register(contract: Record<string, unknown>): string;
  };
  mindTools(scopeId?: string): MindToolkit;
  runAgent(scopeId?: string, options?: { limit?: number; sourceRef?: MemoryRef }): Promise<Record<string, unknown>>;
  agentStatus(scopeId?: string): Promise<Record<string, unknown>>;
  review(candidateId: string, options: { scopeId?: string; action: 'retain' | 'replace' | 'promote' | 'dismiss'; expected?: MemoryRef }): Promise<Record<string, unknown>>;
  dreaming(scopeId?: string, options?: { mode?: 'daily' | 'deep'; force?: boolean; maxBatches?: number }): Promise<Record<string, unknown>>;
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
