import { SmartContextEngine } from './engine.js';

// Shared engine instance — used by both context engine and tool
let engineInstance: SmartContextEngine | null = null;

function getOrCreateEngine(): SmartContextEngine {
  if (!engineInstance) {
    console.log('[SCE] Creating Smart Context Engine instance');
    engineInstance = new SmartContextEngine();
  }
  return engineInstance;
}

// Tool schema for sce_search
const SceSearchSchema = {
  type: 'object' as const,
  properties: {
    query: {
      type: 'string' as const,
      description: 'Semantic search query to find relevant context from workspace embeddings (memory files, project docs, conversations)'
    },
    limit: {
      type: 'number' as const,
      description: 'Maximum number of results to return (default: 5, max: 10)'
    }
  },
  required: ['query']
};

// Plugin entry point
export default function plugin(api: any) {
  console.log('[SCE] Smart Context Engine plugin loading...');

  // Register context engine
  if (api && api.registerContextEngine) {
    api.registerContextEngine('smart-context-engine', () => {
      return getOrCreateEngine();
    });
    console.log('[SCE] Context engine registered');
  } else {
    console.error('[SCE] Failed to register context engine: api.registerContextEngine not available');
    console.error('[SCE] Available API methods:', Object.keys(api || {}));
  }

  // Register sce_search tool — explicit vector search for the LLM
  if (api && api.registerTool) {
    api.registerTool({
      name: 'sce_search',
      description: 'Search workspace knowledge base (embeddings from memory files, project docs, daily notes). Use when you need specific context about past decisions, conversations, or project details that may not be in the system prompt.',
      parameters: SceSearchSchema,
      execute: async (_toolCallId: string, params: any) => {
        const engine = getOrCreateEngine();
        const query = typeof params.query === 'string' ? params.query.trim() : '';
        if (!query) {
          return { content: 'Error: query parameter is required', isError: true };
        }
        const limit = Math.min(Math.max(typeof params.limit === 'number' ? params.limit : 5, 1), 10);

        console.log(`[SCE] sce_search tool called: query="${query.slice(0, 80)}" limit=${limit}`);

        try {
          const results = await (engine as any).vectorSearch(query);
          if (!results || results.length === 0) {
            return { content: 'No relevant results found for this query.' };
          }
          const limited = results.slice(0, limit);
          return { content: `Found ${limited.length} relevant results:\n\n${limited.join('\n\n---\n\n')}` };
        } catch (error) {
          console.error('[SCE] sce_search error:', error);
          return { content: `Search error: ${(error as Error).message}`, isError: true };
        }
      }
    });
    console.log('[SCE] sce_search tool registered');
  } else {
    console.warn('[SCE] registerTool not available — sce_search tool not registered');
  }
}

// For CommonJS compatibility
module.exports = plugin;
module.exports.default = plugin;
