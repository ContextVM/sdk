import { Transport } from '@contextvm/mcp-sdk/shared/transport';
import { JSONRPCMessage } from '@contextvm/mcp-sdk/types.js';
import {
  NostrClientTransport,
  NostrTransportOptions,
} from '../transport/nostr-client-transport.js';
import { withClientPayments } from '../payments/client-payments.js';
import type { ClientPaymentsOptions } from '../payments/client-payments.js';
import { createLogger } from '../core/utils/logger.js';
import {withTimeout} from '../core/utils/utils.js';
import {DEFAULT_TIMEOUT_MS} from '../core/constants.js';
const logger = createLogger('proxy');

/**
 * Options for configuring the NostrMCPProxy.
 */
export interface NostrMCPProxyOptions {
  /**
   * The transport for the local MCP Host (e.g., StdioServerTransport).
   */
  mcpHostTransport: Transport;
  /**
   * Configuration options for the client-facing Nostr transport.
   */
  nostrTransportOptions: NostrTransportOptions;
  /**
   * CEP-8 client payment configuration, forwarded verbatim to
   * {@link withClientPayments} on the internal Nostr transport. Omit for the
   * default (transparent, PMI-agnostic) behavior.
   *
   * For agent hosts (e.g. an LLM reached over stdio), pass
   * `{ paymentInteraction: 'explicit_gating' }`: a priced tool call surfaces a
   * clean `-32042` JSON-RPC error carrying `payment_options`, instead of
   * streaming an invoice that no human is watching. Pass `handlers` for in-band
   * (programmatic) payment so the proxy can settle invoices itself.
   */
  paymentOptions?: ClientPaymentsOptions;
}

/**
 * `NostrMCPProxy` acts as a bridge between a local MCP Host
 * and a remote MCP Server accessible via the Nostr network.
 *
 * It listens for MCP messages from the local host, forwards them over Nostr,
 * and relays the responses back.
 */
export class NostrMCPProxy {
  private mcpHostTransport: Transport;
  private nostrTransport: Transport;
  private isStarted =false;

  constructor(options: NostrMCPProxyOptions) {
    this.mcpHostTransport = options.mcpHostTransport;
    // Wrap with `withClientPayments` so CEP-8 negotiation (`payment_interaction`,
    // PMIs) and `-32042` / `payment_required` routing match a direct client.
    // No handlers ⇒ PMI-agnostic: explicit_gating surfaces `-32042` as an error;
    // transparent forwards `payment_required` and keeps the request alive with
    // synthetic progress.
    this.nostrTransport = withClientPayments(
      new NostrClientTransport(options.nostrTransportOptions),
      options.paymentOptions ?? {},
    );
  }

  /**
   * Starts the proxy, establishing connections to both the local MCP host
   * and the remote Nostr transport.
   *
   * @returns Promise that resolves when both transports are started
   */
  public async start(): Promise<void> {
    // Set up message handlers
    if (this.isStarted)
      throw new Error('NostrMCPProxy can only be started once. Create a new proxy instance to retry.');
    this.setupEventHandlers();
    const mcp = this.mcpHostTransport;
    const nostr= this.nostrTransport;
    this.isStarted=true;
    // withTimeout(Promise.allSettled([mcp.start(), nostr.start()]), 10000, 'Transport startup timed out');
    const mcpStart = mcp.start();
    const nostrStart = nostr.start();
    const [mcpResult, nostrResult]=await Promise.allSettled([withTimeout(mcpStart, DEFAULT_TIMEOUT_MS, 'MCP host transport startup timed out'), withTimeout(nostrStart, DEFAULT_TIMEOUT_MS, 'Nostr transport startup timed out')]);
    if(mcpResult.status=="fulfilled" && nostrResult.status=="fulfilled"){
    logger.info("Both transports started successfully.");
    return;
    }
    const mcpCleanup =mcpStart.then(()=>mcp.close()).catch((err)=>logger.error('Error closing MCP host transport:', err));
    const nostrCleanup = nostrStart.then(()=>nostr.close()).catch((err)=>logger.error('Error closing Nostr transport:', err));
    if (mcpResult.status=="rejected" && nostrResult.status=="rejected"){
    throw Object.assign(new Error('Both transports failed to start'), {
      errors: [mcpResult.reason, nostrResult.reason],
    });
    }
    else if (nostrResult.status=="rejected"){
      try{
        await mcpCleanup;
      } catch (err) {
        logger.error('Error closing MCP host transport:', err);
      }
      throw nostrResult.reason;
    }
    else if (mcpResult.status=="rejected" && nostrResult.status=="fulfilled"){
      try{
        await nostrCleanup;
      } catch (err) {
        logger.error('Error closing Nostr transport:', err);
      }
      throw mcpResult.reason;
    }
    logger.info('NostrMCPProxy started.');
  }

  /**
   * Stops the proxy and closes all connections.
   *
   * @returns Promise that resolves when both transports are closed
   */
  public async stop(): Promise<void> {
    await this.mcpHostTransport.close();
    await this.nostrTransport.close();
    logger.info('NostrMCPProxy stopped.');
  }

  private setupEventHandlers(): void {
    // Forward messages from the local host to Nostr.
    this.mcpHostTransport.onmessage = (message: JSONRPCMessage) => {
      this.nostrTransport
        .send(message)
        .catch((err) => logger.error('Error sending message to Nostr:', err));
    };
    this.mcpHostTransport.onerror = (err) =>
      logger.error('MCP Host Transport Error:', err);
    this.mcpHostTransport.onclose = () =>
      logger.info('MCP Host Transport closed');

    // Forward messages from Nostr back to the local host.
    this.nostrTransport.onmessage = (message: JSONRPCMessage) => {
      this.mcpHostTransport
        .send(message)
        .catch((err) =>
          logger.error('Error sending message to local host:', err),
        );
    };
    this.nostrTransport.onerror = (err) =>
      logger.error('Nostr Transport Error:', err);
    this.nostrTransport.onclose = () => logger.info('Nostr Transport closed');
  }
}
