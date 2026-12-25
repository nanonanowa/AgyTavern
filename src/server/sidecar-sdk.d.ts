declare module 'sidecar_sdk' {
  export interface ResponseOptions {
    contentType?: string;
    status?: number;
    headers?: Record<string, string>;
  }

  export class Response {
    body: string | Buffer | Uint8Array;
    contentType: string;
    status: number;
    headers?: Record<string, string>;
    constructor(body: string | Buffer | Uint8Array, options?: ResponseOptions);
  }

  export class SidecarApp {
    readonly config: {
      projectId?: string;
      conversationId?: string;
    };
    sendMessage(
      conversationId: string,
      message: string,
      opts?: { title?: string; projectId?: string },
    ): unknown;
    startConversation(
      message: string,
      opts?: { model?: string; projectId?: string },
    ): unknown;
    getConversationMetadata(conversationId: string): Record<string, unknown>;
    page(
      routePath: string,
      handler: () => string | Response | Promise<string | Response>,
    ): void;
    api(
      routePath: string,
      handler: (data: Record<string, unknown>) => unknown | Promise<unknown>,
      method?: string,
    ): void;
    run(): Promise<unknown>;
    close(): Promise<void>;
  }
}
