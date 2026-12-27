import {
  JSONRPCMessage,
  JSONRPCMessageSchema,
  JSONRPCRequest,
} from '@contextvm/mcp-sdk/types.js';
import { NostrEvent } from 'nostr-tools';

/**
 * Sleeps for a specified number of milliseconds.
 * @param ms The number of milliseconds to sleep.
 * @returns A promise that resolves after the specified number of milliseconds.
 */
export const sleep = (ms: number) =>
  new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Validates a message against the MCP SDK's JSON-RPC message schema.
 * @param message The message to validate.
 * @returns The validated JSONRPCMessage if valid, null otherwise.
 */
export function validateMessage(message: unknown): JSONRPCMessage | null {
  try {
    return JSONRPCMessageSchema.parse(message);
  } catch {
    return null;
  }
}

/**
 * Injects the client's public key into the _meta field of an MCP request message.
 * This function performs in-place mutation for optimal performance.
 *
 * @param request The JSON-RPC request message to modify (must be a request).
 * @param clientPubkey The client's Nostr public key to inject.
 */
export function injectClientPubkey(
  request: JSONRPCRequest,
  clientPubkey: string,
): void {
  // Only inject if params exists
  if (!request.params) {
    return;
  }

  // In-place mutation: create or update _meta with clientPubkey
  if (!request.params._meta) {
    request.params._meta = { clientPubkey };
  } else {
    request.params._meta.clientPubkey = clientPubkey;
  }
}

/**
 * Removes any client-supplied CEP-75 `authPubkey` from a message's
 * `params._meta` and top-level `_meta`, so a client cannot plant an identity.
 * Applies to every inbound request and notification, injected or not.
 * Mutates the message in place.
 */
export function stripAuthPubkey(message: JSONRPCMessage): void {
  const record = message as {
    _meta?: Record<string, unknown>;
    params?: { _meta?: Record<string, unknown> };
  };
  if (isPlainObject(record._meta)) {
    delete record._meta.authPubkey;
  }
  if (isPlainObject(record.params) && isPlainObject(record.params._meta)) {
    delete record.params._meta.authPubkey;
  }
}

/**
 * Injects the CEP-75 identity into `params._meta.authPubkey`, creating
 * `params` and `_meta` when the message has none. Mutates in place.
 */
export function injectAuthPubkey(
  message: JSONRPCMessage,
  authPubkey: string,
): void {
  const record = message as {
    params?: { _meta?: Record<string, unknown> } & Record<string, unknown>;
  };
  if (!isPlainObject(record.params)) {
    record.params = {};
  }
  const params = record.params as { _meta?: Record<string, unknown> };
  if (!isPlainObject(params._meta)) {
    params._meta = {};
  }
  params._meta.authPubkey = authPubkey;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Injects the inbound Nostr request event id into the `_meta` field of an MCP
 * request message.
 * This function performs in-place mutation for optimal performance.
 *
 * @param request The JSON-RPC request message to modify (must be a request).
 * @param requestEventId The inbound signed Nostr request event id.
 */
export function injectRequestEventId(
  request: JSONRPCRequest,
  requestEventId: string,
): void {
  if (!request.params) {
    return;
  }

  if (!request.params._meta) {
    request.params._meta = { requestEventId };
  } else {
    request.params._meta.requestEventId = requestEventId;
  }
}

/**
 * Wraps a Promise with a timeout.
 * @param promise The promise to wrap.
 * @param timeoutMs Timeout in milliseconds.
 * @param errorMessage Error message for the timeout.
 * @returns A promise that resolves or rejects with the original result/error, or rejects on timeout.
 */
export function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  errorMessage: string = 'Operation timed out',
): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(errorMessage));
    }, timeoutMs);

    promise
      .then((result) => {
        clearTimeout(timer);
        resolve(result);
      })
      .catch((error) => {
        clearTimeout(timer);
        reject(error);
      });
  });
}

/**
 * Transforms Date.now() to seconds.
 * @returns The current time in seconds
 */
export function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

/**
 * Sleeps for a specified number of milliseconds, aborting if the abort signal is aborted.
 */
export async function sleepWithAbort(params: {
  ms: number;
  abortSignal: AbortSignal | undefined;
}): Promise<void> {
  if (params.abortSignal?.aborted) {
    throw new Error('sleep aborted');
  }

  if (!params.abortSignal) {
    await sleep(params.ms);
    return;
  }

  const abortSignal = params.abortSignal;
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      cleanup();
      reject(new Error('sleep aborted'));
    };

    const timeout = setTimeout(() => {
      cleanup();
      resolve();
    }, params.ms);

    const cleanup = () => {
      clearTimeout(timeout);
      abortSignal.removeEventListener('abort', onAbort);
    };

    abortSignal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * A consolidated utility to query Nostr tags from an event or a tag array.
 */
export function queryTags(
  source: NostrEvent | string[][] | undefined,
  name: string,
) {
  const tags = Array.isArray(source) ? source : source?.tags;
  const matches = Array.isArray(tags)
    ? (tags as string[][]).filter((t) => t[0] === name)
    : [];

  return {
    get firstValue(): string | undefined {
      return matches[0]?.[1];
    },
    get allValues(): string[] {
      return matches
        .map((t) => t[1])
        .filter((v): v is string => typeof v === 'string' && v.length > 0);
    },
    get isFlag(): boolean {
      return matches.some((t) => t.length === 1);
    },
  };
}
