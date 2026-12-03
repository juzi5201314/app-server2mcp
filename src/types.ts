export type JsonObject = Record<string, unknown>;
export type RpcId = string | number;
export type Log = (source: string, message: string) => void;

export interface RpcError {
  code: number;
  message: string;
  data?: unknown;
}

export interface Operation {
  id: number;
  method: string;
  status: 'pending' | 'completed' | 'failed';
  result?: unknown;
  error?: RpcError;
}

export interface PendingRequest {
  id: RpcId;
  method: string;
  params?: unknown;
}

export interface ProtocolMethod {
  method: string;
  name: string;
  description: string;
  inputSchema: JsonObject & { type: 'object' };
}

export interface ProtocolCatalog {
  requests: ProtocolMethod[];
  notifications: ProtocolMethod[];
  serverRequests: JsonObject;
  serverResponses: Record<string, unknown>;
}
