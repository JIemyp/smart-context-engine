export interface AgentMessage {
  role: 'user' | 'assistant' | 'system' | 'tool' | 'toolResult' | string;
  content: any;
  [key: string]: any;
}

export enum MessageContextType {
  USER_QUERY = "user_query",
  COMPLETION_EVENT = "completion_event",
  HEARTBEAT = "heartbeat",
  SYSTEM_EVENT = "system_event",
  SUBAGENT_RESULT = "subagent_result"
}

export interface MessageClassification {
  type: MessageContextType;
  confidence: number;
  reason?: string;
  extractedQuery?: string;
}
