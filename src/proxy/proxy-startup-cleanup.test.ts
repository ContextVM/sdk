import { NostrMCPProxy } from './index.js';
import { test, expect } from 'bun:test';
import { PrivateKeySigner } from '../signer/index.js';
test('cleans up the relay subscription', async () => {
  const signer = new PrivateKeySigner('1'.padEnd(64, '0'));
  const hostError = new Error('MCP host startup failed');
  let activeSubscriptions = 0;
  let markSubscribed!: () => void;
  const subscribed = new Promise<void>((resolve) => {
    markSubscribed = resolve;
  });

  const proxy = new NostrMCPProxy({
    mcpHostTransport: {
      async start() {
        await subscribed;
        throw hostError;
      },
      async close() {},
      async send() {},
    },
    nostrTransportOptions: {
      signer,
      serverPubkey: await signer.getPublicKey(),
      relayHandler: {
        getRelayUrls: () => ['ws://127.0.0.1'],
        async connect() {},
        async disconnect() {},
        async publish() {},
        async subscribe() {
          activeSubscriptions++;
          markSubscribed();
          return () => {
            activeSubscriptions = 0;
          };
        },
        unsubscribe() {
          activeSubscriptions = 0;
        },
      },
    },
  });
  try {
    await expect(proxy.start()).rejects.toThrow(hostError.message);
    expect(activeSubscriptions).toBe(0);
    await expect(proxy.start()).rejects.toThrow(
      'Create a new proxy instance to retry.',
    );
  } finally {
    await proxy.stop();
  }
});

test('cleans up the proxy startup when relay subscription fails', async () => {
  const signer = new PrivateKeySigner('1'.padEnd(64, '0'));
  const relayError = new Error('Relay connection failed');
  let hostCloseCalls = 0;

  let markHostStarted!: () => void;
  const hostStarted = new Promise<void>((resolve) => {
    markHostStarted = resolve;
  });

  const proxy = new NostrMCPProxy({
    mcpHostTransport: {
      async start() {
        markHostStarted();
      },
      async close() {
        hostCloseCalls++;
      },
      async send() {},
    },
    nostrTransportOptions: {
      signer,
      serverPubkey: await signer.getPublicKey(),
      relayHandler: {
        getRelayUrls: () => ['ws://127.0.0.1'],
        async connect() {
          await hostStarted;
          throw relayError;
        },
        async disconnect() {},
        async publish() {},
        async subscribe() {
          return () => {};
        },
        unsubscribe() {},
      },
    },
  });

  try {
    await expect(proxy.start()).rejects.toThrow(relayError.message);
    expect(hostCloseCalls).toBe(1);
  } finally {
    await proxy.stop();
  }
});

test('reports both errors when both transports fail to start', async () => {
  const signer = new PrivateKeySigner('1'.padStart(64, '0'));
  const hostError = new Error('MCP host startup failed');
  const relayError = new Error('Relay connection failed');

  const proxy = new NostrMCPProxy({
    mcpHostTransport: {
      async start() {
        throw hostError;
      },
      async close() {},
      async send() {},
    },
    nostrTransportOptions: {
      signer,
      serverPubkey: await signer.getPublicKey(),
      relayHandler: {
        getRelayUrls: () => ['ws://127.0.0.1'],
        async connect() {
          throw relayError;
        },
        async disconnect() {},
        async publish() {},
        async subscribe() {
          return () => {};
        },
        unsubscribe() {},
      },
    },
  });

  try {
    await expect(proxy.start()).rejects.toMatchObject({
      message: 'Both transports failed to start',
      errors: [hostError, relayError],
    });
  } finally {
    await proxy.stop();
  }
});

test('releases a subscription that opens after MCP host startup fails', async () => {
  const signer = new PrivateKeySigner('1'.padStart(64, '0'));
  const hostError = new Error('MCP host startup failed');
  let subscriptionClosed = false;

  let markSubscribeEntered!: () => void;
  const subscribeEntered = new Promise<void>((resolve) => {
    markSubscribeEntered = resolve;
  });

  let allowSubscribeToFinish!: () => void;
  const canFinishSubscribing = new Promise<void>((resolve) => {
    allowSubscribeToFinish = resolve;
  });

  const proxy = new NostrMCPProxy({
    mcpHostTransport: {
      async start() {
        await subscribeEntered;
        throw hostError;
      },
      async close() {},
      async send() {},
    },
    nostrTransportOptions: {
      signer,
      serverPubkey: await signer.getPublicKey(),
      relayHandler: {
        getRelayUrls: () => ['ws://127.0.0.1'],
        async connect() {},
        async disconnect() {},
        async publish() {},
        async subscribe() {
          markSubscribeEntered();
          await canFinishSubscribing;
          return () => {
            subscriptionClosed = true;
          };
        },
        unsubscribe() {},
      },
    },
  });

  try {
    const startup = proxy.start(1000);

    await subscribeEntered;
    // Let the host failure reach the proxy while Nostr is still paused.
    await Bun.sleep(10);
    allowSubscribeToFinish();

    await expect(startup).rejects.toBe(hostError);
    expect(subscriptionClosed).toBe(true);
  } finally {
    await proxy.stop();
  }
});

test('rejects a duplicate start and keeps the subscription open', async () => {
  const signer = new PrivateKeySigner('1'.padStart(64, '0'));
  let subscriptionClosed = false;

  const proxy = new NostrMCPProxy({
    mcpHostTransport: {
      async start() {},
      async close() {},
      async send() {},
    },
    nostrTransportOptions: {
      signer,
      serverPubkey: await signer.getPublicKey(),
      relayHandler: {
        getRelayUrls: () => ['ws://127.0.0.1'],
        async connect() {},
        async disconnect() {},
        async publish() {},
        async subscribe() {
          return () => {
            subscriptionClosed = true;
          };
        },
        unsubscribe() {},
      },
    },
  });

  try {
    await proxy.start();
    await expect(proxy.start()).rejects.toThrow(
      'Create a new proxy instance to retry.',
    );
    expect(subscriptionClosed).toBe(false);
  } finally {
    await proxy.stop();
  }
});
test('closes the MCP host if it starts after the proxy times out', async () => {
  const signer = new PrivateKeySigner('1'.padStart(64, '0'));
  const relayError = new Error('Relay connection failed');
  let hostCloseCalls = 0;

  let finishHostStart!: () => void;
  const hostStarting = new Promise<void>((resolve) => {
    finishHostStart = resolve;
  });

  let markHostClosed!: () => void;
  const hostClosed = new Promise<void>((resolve) => {
    markHostClosed = resolve;
  });

  const proxy = new NostrMCPProxy({
    mcpHostTransport: {
      async start() {
        await hostStarting;
      },
      async close() {
        hostCloseCalls++;
        markHostClosed();
      },
      async send() {},
    },
    nostrTransportOptions: {
      signer,
      serverPubkey: await signer.getPublicKey(),
      relayHandler: {
        getRelayUrls: () => ['ws://127.0.0.1'],
        async connect() {
          throw relayError;
        },
        async disconnect() {},
        async publish() {},
        async subscribe() {
          return () => {};
        },
        unsubscribe() {},
      },
    },
  });

  try {
    await expect(proxy.start(1000)).rejects.toMatchObject({
      message: 'Both transports failed to start',
      errors: [new Error('MCP host transport startup timed out'), relayError],
    });
    expect(hostCloseCalls).toBe(0);

    await expect(proxy.start(1000)).rejects.toThrow(
      'Create a new proxy instance to retry.',
    );

    finishHostStart();
    await hostClosed;
    expect(hostCloseCalls).toBe(1);
  } finally {
    finishHostStart();
    await proxy.stop();
  }
}, 3000);
