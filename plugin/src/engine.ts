import { MessageContextType } from './types.js';
import type { MessageClassification } from './types.js';

// Basic types for the Smart Context Engine
interface AgentMessage {
  role: 'user' | 'assistant' | 'system';
  content: string | Array<{ type: string; text?: string; [key: string]: any }>;
}

interface ContextEngineInfo {
  id: string;
  name: string;
  version?: string;
  ownsCompaction?: boolean;
}

interface AssembleResult {
  messages: AgentMessage[];
  estimatedTokens: number;
  systemPromptAddition?: string;
}

interface CompactResult {
  ok: boolean;
  compacted: boolean;
  reason?: string;
  result?: {
    summary?: string;
    firstKeptEntryId?: string;
    tokensBefore: number;
    tokensAfter?: number;
    details?: unknown;
  };
}

interface IngestResult {
  ingested: boolean;
}

interface BootstrapResult {
  bootstrapped: boolean;
  importedMessages?: number;
  reason?: string;
}

interface ContextEngine {
  readonly info: ContextEngineInfo;
  bootstrap?(params: { sessionId: string; sessionKey?: string; sessionFile: string }): Promise<BootstrapResult>;
  ingest(params: { sessionId: string; sessionKey?: string; message: AgentMessage; isHeartbeat?: boolean }): Promise<IngestResult>;
  assemble(params: { sessionId: string; sessionKey?: string; messages: AgentMessage[]; tokenBudget?: number }): Promise<AssembleResult>;
  compact(params: { sessionId: string; sessionKey?: string; sessionFile: string; tokenBudget?: number; force?: boolean; currentTokenCount?: number }): Promise<CompactResult>;
  dispose?(): Promise<void>;
}

// Resolve configuration from environment variables with sensible defaults
function resolveConfig() {
  const homeDir = process.env.HOME || process.env.USERPROFILE || '/home/user';
  const defaultEmbeddingsDir = `${homeDir}/.smart-context-engine/embeddings`;
  const defaultDbPath = `${homeDir}/.smart-context-engine/sce.db`;

  return {
    dbPath: process.env.SCE_DB_PATH || defaultDbPath,
    embeddingsDir: process.env.SCE_EMBEDDINGS_DIR || defaultEmbeddingsDir,
    pythonPath: process.env.SCE_PYTHON_PATH || 'python3',
  };
}

// System message patterns that should NOT be used as search queries
const SYSTEM_PATTERNS = [
  'A completed subagent task is ready',
  'A completed subagent task',
  'subagent_announce',
  'Internal task completion event',
  '[Internal task completion',
  'HEARTBEAT',
  'heartbeat poll',
  'Read HEARTBEAT.md',
  '[Subagent Context]',
  '[Subagent Task]',
  'Conversation info (untrusted metadata)',
  'Pre-compaction memory flush',
  'OpenClaw runtime context',
  'A new session was started via /new',
  'Run your Session Startup sequence',
];

function extractTextFromContent(content: any): string {
  let raw = '';
  if (typeof content === 'string') raw = content;
  else if (Array.isArray(content)) {
    raw = content
      .filter((b: any) => b.type === 'text')
      .map((b: any) => b.text || '')
      .join('\n');
  }
  // Strip OpenClaw envelope metadata — extract only the real user text after the envelope blocks
  // Envelope format: "Conversation info (untrusted metadata):\n```json\n{...}\n```\n\nSender ...:\n```json\n{...}\n```\n\n<real text>"
  if (raw.includes('Conversation info')) {
    // Find the last closing markdown code fence followed by blank line
    const fenceEnd = raw.lastIndexOf('```\n\n');
    if (fenceEnd !== -1) {
      const afterEnvelope = raw.slice(fenceEnd + 5).trim();
      if (afterEnvelope.length > 2) return afterEnvelope;
    }
    // Fallback: try }\n\n pattern (older format without code fences)
    const envelopeEnd = raw.lastIndexOf('}\n\n');
    if (envelopeEnd !== -1) {
      const afterEnvelope = raw.slice(envelopeEnd + 3).trim();
      if (afterEnvelope.length > 2) return afterEnvelope;
    }
  }
  return raw;
}

function isSystemMessage(text: string): boolean {
  return SYSTEM_PATTERNS.some(pattern => text.includes(pattern));
}

function classifyMessageContext(messages: AgentMessage[]): MessageClassification {
  if (messages.length === 0) {
    return { type: MessageContextType.SYSTEM_EVENT, confidence: 0.5 };
  }

  // Find last user message (assemble may be called after assistant response)
  const lastUserMsg = [...messages].reverse().find(m => m.role === 'user');
  const lastMessage = lastUserMsg || messages[messages.length - 1];
  const text = extractTextFromContent(lastMessage.content);

  // Completion events from sub-agents
  if (text.includes('A completed subagent task') ||
      text.includes('subagent_announce') ||
      text.includes('Internal task completion') ||
      text.includes('[Internal task completion')) {
    return { type: MessageContextType.COMPLETION_EVENT, confidence: 0.95, reason: 'subagent completion detected' };
  }

  // Heartbeat
  if (text.includes('HEARTBEAT') || text.includes('heartbeat poll') || text.includes('Read HEARTBEAT.md')) {
    return { type: MessageContextType.HEARTBEAT, confidence: 0.9, reason: 'heartbeat detected' };
  }

  // Subagent context (task assignment)
  if (text.includes('[Subagent Context]') || text.includes('[Subagent Task]')) {
    return { type: MessageContextType.SUBAGENT_RESULT, confidence: 0.85, reason: 'subagent task context' };
  }

  // System role message
  if (lastMessage.role === 'system') {
    return { type: MessageContextType.SYSTEM_EVENT, confidence: 0.8, reason: 'system role message' };
  }

  // Normal user query
  if (lastMessage.role === 'user') {
    return { type: MessageContextType.USER_QUERY, confidence: 0.9 };
  }

  return { type: MessageContextType.SYSTEM_EVENT, confidence: 0.5 };
}

/**
 * Find the last real user query in message history, skipping system/internal messages.
 * Used when the most recent message is a completion event or heartbeat.
 */
function findLastRealUserQuery(messages: AgentMessage[]): string | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg.role !== 'user') continue;
    const text = extractTextFromContent(msg.content);
    if (!text || text.length < 3) continue;
    if (isSystemMessage(text)) continue;
    return text.slice(0, 500);
  }
  return null;
}

/**
 * Determine the effective search query based on message classification.
 */
function getEffectiveQuery(messages: AgentMessage[]): { query: string; classification: MessageClassification } {
  const classification = classifyMessageContext(messages);

  let query: string;
  switch (classification.type) {
    case MessageContextType.COMPLETION_EVENT:
    case MessageContextType.SUBAGENT_RESULT:
      // Find the last real user query, ignoring system messages
      query = findLastRealUserQuery(messages) || 'workspace recent activity';
      break;
    case MessageContextType.HEARTBEAT:
      query = 'recent workspace activity status';
      break;
    case MessageContextType.USER_QUERY:
      // Normal flow — use the last user message
      query = findLastRealUserQuery(messages) || 'workspace overview';
      break;
    default:
      query = 'workspace overview';
  }

  classification.extractedQuery = query;
  return { query, classification };
}

export class SmartContextEngine implements ContextEngine {
  readonly info: ContextEngineInfo = {
    id: 'smart-context-engine',
    name: 'Smart Context Engine',
    version: '0.4.0',
    ownsCompaction: false // Let OpenClaw handle compaction
  };

  private config = resolveConfig();

  async bootstrap(params: { sessionId: string; sessionKey?: string; sessionFile: string }): Promise<BootstrapResult> {
    console.log(`[SCE] Bootstrap for session ${params.sessionId}`);

    try {
      const fs = require('fs');
      const path = require('path');
      // Ensure DB directory exists
      const dbDir = path.dirname(this.config.dbPath);
      if (!fs.existsSync(dbDir)) {
        fs.mkdirSync(dbDir, { recursive: true });
        console.log(`[SCE] Created DB directory: ${dbDir}`);
      }

      return {
        bootstrapped: true,
        importedMessages: 0
      };
    } catch (error) {
      console.error('[SCE] Bootstrap error:', error);
      return {
        bootstrapped: false,
        reason: `Bootstrap failed: ${(error as Error).message}`
      };
    }
  }

  private lastUserQuery: Map<string, string> = new Map();

  async ingest(params: {
    sessionId: string;
    sessionKey?: string;
    message: AgentMessage;
    isHeartbeat?: boolean;
  }): Promise<IngestResult> {
    console.log(`[SCE] Ingesting message for session ${params.sessionId}, heartbeat: ${params.isHeartbeat}`);
    // Store last user message text for use as query in next assemble()
    const rawText = extractTextFromContent(params.message.content);
    console.log(`[SCE] ingest: role=${params.message.role} sys=${isSystemMessage(rawText)} text="${rawText.slice(0, 60)}"`);
    if (params.message.role === 'user') {
      let queryText = rawText;
      // Safety net: if extractTextFromContent didn't fully strip envelope, try here
      if (isSystemMessage(queryText)) {
        // Try markdown code fence first (format: ```json\n{...}\n```\n\n<real text>)
        const fenceEnd = queryText.lastIndexOf('```\n\n');
        if (fenceEnd !== -1) {
          const after = queryText.slice(fenceEnd + 5).trim();
          if (after.length > 2 && !isSystemMessage(after)) queryText = after;
        }
      }
      if (queryText && queryText.length > 2 && !isSystemMessage(queryText)) {
        this.lastUserQuery.set(params.sessionId, queryText.slice(0, 500));
        console.log(`[SCE] ingest: saved query="${queryText.slice(0, 60)}"`);
      }
    }

    // Save meaningful messages to SCE DB via embed.py
    try {
      // Skip system messages and heartbeats
      if (params.isHeartbeat) {
        console.log('[SCE] ingest: skipping heartbeat message');
        return { ingested: true };
      }
      if (params.message.role === 'system') {
        console.log('[SCE] ingest: skipping system message');
        return { ingested: true };
      }

      // Extract clean text for storage
      const storeText = extractTextFromContent(params.message.content);

      // Skip very short messages
      if (storeText.length < 30) {
        console.log(`[SCE] ingest: skipping short message (${storeText.length} chars)`);
        return { ingested: true };
      }

      // Skip system-pattern messages
      if (isSystemMessage(storeText)) {
        console.log('[SCE] ingest: skipping system-pattern message');
        return { ingested: true };
      }

      // Store in SCE DB
      this.storeEmbedding(storeText, {
        role: params.message.role,
        sessionId: params.sessionId,
      }, 'session_turn', params.sessionKey);
    } catch (error) {
      // Don't crash on embed failures
      console.error('[SCE] ingest: embed error (non-fatal):', (error as Error).message?.slice(0, 200));
    }

    return { ingested: true };
  }

  async assemble(params: {
    sessionId: string;
    sessionKey?: string;
    messages: AgentMessage[];
    tokenBudget?: number;
  }): Promise<AssembleResult> {
    const startTime = Date.now();
    console.log(`[SCE] assemble: ${params.messages.length} msgs, budget=${params.tokenBudget}`);

    // Apply thinking blocks preservation
    const preservedMessages = this.preserveThinkingBlocks(params.messages);

    // Calculate token estimate (rough estimation: ~4 chars per token)
    const totalChars = preservedMessages.reduce((acc, msg) => {
      const content = this.getMessageContent(msg);
      return acc + content.length;
    }, 0);
    const estimatedTokens = Math.ceil(totalChars / 4);

    // Classify message context and get effective query
    let { query: effectiveQuery, classification } = getEffectiveQuery(preservedMessages);
    // Use last ingested user query if available.
    // IMPORTANT: Do NOT delete the cached query here!
    // Flow: ingest(user_msg) saves query → assemble() reads it → next ingest() overwrites it.
    // If we delete here, the next assemble() (before new ingest) would have no query.
    const cachedQuery = this.lastUserQuery.get(params.sessionId);
    if (cachedQuery) {
      effectiveQuery = cachedQuery;
      // NOT deleting — ingest() will overwrite when next user message arrives
    }
    console.log(`[SCE] classify: type=${classification.type} confidence=${classification.confidence} query="${effectiveQuery.slice(0, 80)}"${classification.reason ? ` reason=${classification.reason}` : ''}`);

    // Generate context enhancement using the effective query
    const contextEnhancement = await this.generateContextEnhancement(preservedMessages, effectiveQuery);

    const elapsed = Date.now() - startTime;
    console.log(`[SCE] assemble done: ${elapsed}ms, tokens=${estimatedTokens}, enhancement=${contextEnhancement ? contextEnhancement.length + ' chars' : 'none'}`);

    return {
      messages: preservedMessages,
      estimatedTokens,
      systemPromptAddition: contextEnhancement || undefined
    };
  }

  async compact(params: {
    sessionId: string;
    sessionKey?: string;
    sessionFile: string;
    tokenBudget?: number;
    force?: boolean;
    currentTokenCount?: number;
  }): Promise<CompactResult> {
    console.log(`[SCE] Compact requested for session ${params.sessionId}, force: ${params.force}`);

    // Before delegating to OpenClaw, save compacted messages to SCE DB
    try {
      const fs = require('fs');
      if (fs.existsSync(params.sessionFile)) {
        const sessionRaw = fs.readFileSync(params.sessionFile, 'utf-8');
        let sessionData: any;
        try {
          sessionData = JSON.parse(sessionRaw);
        } catch {
          console.log('[SCE] compact: could not parse session file, skipping SCE DB save');
          sessionData = null;
        }

        if (sessionData) {
          // Session file may have messages at top level or nested
          const messages: AgentMessage[] = Array.isArray(sessionData)
            ? sessionData
            : (sessionData.messages || sessionData.history || []);

          console.log(`[SCE] compact: found ${messages.length} messages in session file`);

          // Estimate which messages will be compacted (everything except the most recent few)
          // OpenClaw typically keeps the last N messages; we save the ones being dropped
          // Heuristic: save all non-system messages except the last 10
          const toCompact = messages.slice(0, Math.max(0, messages.length - 10));
          console.log(`[SCE] compact: saving ${toCompact.length} messages to SCE DB`);

          let savedCount = 0;
          for (const msg of toCompact) {
            if (msg.role === 'system') continue;
            const text = extractTextFromContent(msg.content);
            if (!text || text.length < 30) continue;
            if (isSystemMessage(text)) continue;

            this.storeEmbedding(text, {
              role: msg.role,
              sessionId: params.sessionId,
              compacted: true,
            }, 'compaction', params.sessionKey);
            savedCount++;
          }
          console.log(`[SCE] compact: saved ${savedCount} messages to SCE DB`);
        }
      } else {
        console.log(`[SCE] compact: session file not found: ${params.sessionFile}`);
      }
    } catch (error) {
      // Don't crash on embed failures
      console.error('[SCE] compact: embed error (non-fatal):', (error as Error).message?.slice(0, 200));
    }

    // We don't handle compaction ourselves - let OpenClaw do it
    return {
      ok: true,
      compacted: false,
      reason: 'Smart Context Engine delegates compaction to OpenClaw runtime'
    };
  }

  // CRITICAL: Preserve thinking blocks order and content
  preserveThinkingBlocks(messages: AgentMessage[]): AgentMessage[] {
    let lastAssistantIdx = -1;
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].role === 'assistant') {
        lastAssistantIdx = i;
        break;
      }
    }

    let changed = false;
    const result = messages.map((msg: AgentMessage, idx: number) => {
      if (idx === lastAssistantIdx) return msg; // NEVER touch latest assistant
      if (msg.role !== 'assistant' || !Array.isArray(msg.content)) return msg;

      const hasThinking = (msg.content as any[]).some((b: any) => b.type === 'thinking' || b.type === 'redacted_thinking');
      if (!hasThinking) return msg;

      const thinking = (msg.content as any[]).filter((b: any) => b.type === 'thinking' || b.type === 'redacted_thinking');
      const rest = (msg.content as any[]).filter((b: any) => b.type !== 'thinking' && b.type !== 'redacted_thinking');

      if (thinking.length === 0 || rest.length === 0) return msg;

      // Check if already in correct order
      const firstThinkingIdx = (msg.content as any[]).findIndex((b: any) => b.type === 'thinking' || b.type === 'redacted_thinking');
      if (firstThinkingIdx === 0) return msg; // already correct

      changed = true;
      return { ...msg, content: [...thinking, ...rest] };
    });

    if (!changed) return messages;
    return result;
  }

  private async generateContextEnhancement(messages: AgentMessage[], effectiveQuery?: string): Promise<string> {
    if (messages.length === 0) return '';

    try {
      // Use the pre-classified effective query if available
      let searchQuery: string;
      if (effectiveQuery) {
        searchQuery = effectiveQuery.slice(0, 200);
      } else {
        // Fallback: extract from recent messages
        const recentMessages = messages.slice(-3);
        const queries = recentMessages
          .map(msg => this.getMessageContent(msg))
          .filter(content => content.length > 0)
          .map(content => content.slice(0, 200))
          .slice(0, 2);
        if (queries.length === 0) return '';
        searchQuery = queries[0];
      }

      // Try vector search if available
      const searchResults = await this.vectorSearch(searchQuery);

      if (searchResults.length > 0) {
        console.log(`[SCE] context: ${searchResults.length} docs from SCE DB, query="${searchQuery.slice(0, 50)}"`);
        return `## Smart Context Enhancement\n\nRelevant context:\n${searchResults.slice(0, 3).join('\n')}\n\n`;
      }

      return '';
    } catch (error) {
      console.error('[SCE] Context enhancement error:', error);
      return '';
    }
  }

  async vectorSearch(query: string): Promise<string[]> {
    try {
      const { execSync } = require('child_process');
      const fs = require('fs');
      const os = require('os');
      const path = require('path');

      const embedScript = path.join(this.config.embeddingsDir, 'embed.py');

      // Check if embed.py exists
      if (!fs.existsSync(embedScript)) {
        console.log('[SCE] embed.py not found, skipping vector search');
        return [];
      }

      console.log(`[SCE] vectorSearch: "${query.slice(0, 60)}"`);

      const PYTHON = this.config.pythonPath;
      const EMBED_DIR = this.config.embeddingsDir;
      const tmpFile = path.join(os.tmpdir(), `sce_search_${Date.now()}.py`);
      const script = [
        'import sys, json',
        `sys.path.insert(0, ${JSON.stringify(EMBED_DIR)})`,
        'from embed import search',
        `results = search(${JSON.stringify(query)}, limit=10)`,
        'print(json.dumps(results))'
      ].join('\n');
      fs.writeFileSync(tmpFile, script);
      let result: string;
      try {
        result = execSync(`${PYTHON} ${tmpFile}`, {
          encoding: 'utf-8',
          timeout: 20000,
          maxBuffer: 2 * 1024 * 1024,
          env: {
            ...process.env,
            SCE_DB_PATH: this.config.dbPath,
            SCE_EMBEDDINGS_DIR: this.config.embeddingsDir,
          }
        });
      } finally {
        try { fs.unlinkSync(tmpFile); } catch {}
      }

      const searchResults = JSON.parse(result.trim());

      // Filter results with minimum similarity threshold
      const MIN_SIMILARITY = 0.25;
      const filtered = searchResults
        .filter((r: any) => (r.content || r.text) && (r.similarity === undefined || r.similarity >= MIN_SIMILARITY))
        .slice(0, 5)
        .map((r: any) => {
          const content = r.content || r.text || '';
          let meta = r.metadata || {};
          if (typeof meta === 'string') { try { meta = JSON.parse(meta); } catch { meta = {}; } }
          const fp = typeof meta === 'object' ? (meta.file_path || '') : '';
          const score = r.similarity ? r.similarity.toFixed(2) : '?';
          return fp ? `[${score}][${fp}]\n${content.slice(0, 400)}` : `[${score}] ${content.slice(0, 400)}`;
        });

      console.log(`[SCE] vectorSearch: ${searchResults.length} raw → ${filtered.length} filtered (min sim=${MIN_SIMILARITY})`);
      return filtered;

    } catch (error) {
      console.error('[SCE] vectorSearch error:', (error as Error).message?.slice(0, 200));
      return []; // Return empty on error — don't pollute context with error messages
    }
  }

  private storeEmbedding(text: string, metadata: Record<string, any>, source: string, sessionKey?: string): void {
    try {
      const { execSync } = require('child_process');
      const fs = require('fs');
      const os = require('os');
      const path = require('path');

      const PYTHON = this.config.pythonPath;
      const EMBED_DIR = this.config.embeddingsDir;

      const tmpFile = path.join(os.tmpdir(), `sce_store_${Date.now()}_${Math.random().toString(36).slice(2)}.py`);
      const script = [
        'import sys, json',
        `sys.path.insert(0, ${JSON.stringify(EMBED_DIR)})`,
        'from embed import store_embedding',
        `result = store_embedding(`,
        `  ${JSON.stringify(text)},`,
        `  metadata=${JSON.stringify(metadata)},`,
        `  source=${JSON.stringify(source)},`,
        `  session_key=${JSON.stringify(sessionKey || null)}`,
        `)`,
        'print(json.dumps({"stored": bool(result)}))'
      ].join('\n');
      fs.writeFileSync(tmpFile, script);
      let result: string;
      try {
        result = execSync(`${PYTHON} ${tmpFile}`, {
          encoding: 'utf-8',
          timeout: 15000,
          maxBuffer: 512 * 1024,
          env: {
            ...process.env,
            SCE_DB_PATH: this.config.dbPath,
            SCE_EMBEDDINGS_DIR: this.config.embeddingsDir,
          }
        });
      } finally {
        try { fs.unlinkSync(tmpFile); } catch {}
      }
      const parsed = JSON.parse(result.trim());
      console.log(`[SCE] storeEmbedding: stored=${parsed.stored} source=${source} len=${text.length}`);
    } catch (error) {
      console.error('[SCE] storeEmbedding error (non-fatal):', (error as Error).message?.slice(0, 200));
    }
  }

  private getMessageContent(msg: AgentMessage): string {
    if (typeof msg.content === 'string') {
      return msg.content;
    }
    if (Array.isArray(msg.content)) {
      return (msg.content as any[])
        .filter((block: any) => block.type === 'text')
        .map((block: any) => block.text || '')
        .join('\n');
    }
    return '';
  }

  async dispose(): Promise<void> {
    console.log('[SCE] Disposing Smart Context Engine');
    // Cleanup any resources if needed
  }
}
