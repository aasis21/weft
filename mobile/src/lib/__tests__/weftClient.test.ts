import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.unmock('../weftClient');
vi.unmock('@/lib/weftClient');

const shared = vi.hoisted(() => ({
  close: vi.fn<() => Promise<void>>(),
  connect: vi.fn<() => Promise<void>>(),
}));

vi.mock('@aasis21/weft-shared', () => ({
  EVENT_TYPE: {
    STREAM: 'stream',
    PROMPT: 'prompt',
    APPROVAL: 'approval',
    DECISION: 'decision',
    ELICITATION: 'elicitation',
    CONTROL: 'control',
  },
  SecureChannel: vi.fn().mockImplementation(() => ({
    connect: shared.connect,
    close: vi.fn(),
    send: vi.fn(),
    onEvent: vi.fn(() => vi.fn()),
    onStatus: vi.fn(() => vi.fn()),
  })),
  createLocalTransport: vi.fn(() => ({ close: shared.close })),
  createSupabaseTransport: vi.fn(),
  createRelayTransport: vi.fn(),
  importKeyPair: vi.fn(),
  generateKeyPair: vi.fn(() =>
    Promise.resolve({
      privateKey: {} as CryptoKey,
      publicKeyB64: 'phone-public-key',
    }),
  ),
  isValidEnvelope: vi.fn(() => true),
  parsePairingPayload: vi.fn(() => ({
    channelId: 'channel-1',
    publicKeyB64: 'laptop-public-key',
    transport: { kind: 'local' },
    pairingToken: 'pairing-token',
    expiresAt: Date.now() + 60_000,
  })),
  sayHello: vi.fn(() => Promise.resolve({ key: {} as CryptoKey })),
}));

describe('pairStation', () => {
  beforeEach(() => {
    shared.close.mockResolvedValue(undefined);
    shared.connect.mockRejectedValue(new Error('connect failed'));
    vi.spyOn(crypto.subtle, 'exportKey').mockResolvedValue({} as JsonWebKey);
  });

  it('closes the transport when client construction fails', async () => {
    const { pairStation } = await import('../weftClient');
    const transport = {
      connect: vi.fn(),
      publish: vi.fn(),
      subscribe: vi.fn(() => vi.fn()),
      close: shared.close,
    };

    await expect(pairStation('{"v":1}', { transport })).rejects.toThrow('connect failed');

    expect(shared.close).toHaveBeenCalledTimes(1);
    const { sayHello } = await import('@aasis21/weft-shared');
    expect(sayHello).toHaveBeenCalledWith(
      expect.objectContaining({ pairingToken: 'pairing-token' }),
    );
  });

  it('rejects an expired first-use QR before opening a transport', async () => {
    const { pairStation } = await import('../weftClient');
    const { parsePairingPayload, sayHello } = await import('@aasis21/weft-shared');
    vi.mocked(parsePairingPayload).mockReturnValueOnce({
      pairVersion: 2,
      channelId: 'expired-channel',
      publicKeyB64: 'laptop-public-key',
      kind: 'listener',
      transport: { kind: 'local' },
      pairingToken: 'expired-token',
      expiresAt: Date.now() - 1,
    });

    await expect(pairStation('expired')).rejects.toThrow(/expired/i);
    expect(sayHello).not.toHaveBeenCalled();
  });
});

describe('connectStation', () => {
  beforeEach(async () => {
    shared.close.mockResolvedValue(undefined);
    shared.connect.mockResolvedValue(undefined);
    vi.spyOn(crypto.subtle, 'importKey').mockResolvedValue({} as CryptoKey);
    const { SecureChannel } = await import('@aasis21/weft-shared');
    vi.mocked(SecureChannel).mockImplementation(
      () =>
        ({
          connect: shared.connect,
          close: vi.fn(),
          send: vi.fn(),
          onEvent: vi.fn(() => vi.fn()),
          onStatus: vi.fn(() => vi.fn()),
        }) as never,
    );
  });

  it('reuses the stored keypair and completes an authenticated reconnect handshake', async () => {
    const { connectStation } = await import('../weftClient');
    const { sayHello, generateKeyPair } = await import('@aasis21/weft-shared');
    const transport = {
      connect: vi.fn(),
      publish: vi.fn(),
      subscribe: vi.fn(() => vi.fn()),
      close: shared.close,
    };

    await connectStation(
      {
        channelId: 'channel-1',
        pairVersion: 2,
        pub: 'laptop-public-key',
        publicKeyB64: 'my-stored-phone-key',
        privateKeyJwk: { kty: 'EC', crv: 'P-256', x: 'x', y: 'y', d: 'd' } as JsonWebKey,
        transport: { kind: 'local' },
      },
      { transport },
    );

    // Station trusts one phone key: a fresh keypair here would look like a different phone.
    expect(generateKeyPair).not.toHaveBeenCalled();
    expect(sayHello).toHaveBeenCalledWith(
      expect.objectContaining({
        keyPair: expect.objectContaining({ publicKeyB64: 'my-stored-phone-key' }),
        peerPublicKeyB64: 'laptop-public-key',
        waitForAck: true,
        pairVersion: 2,
      }),
    );
  });
});

describe('pairStation with a devtunnel transport descriptor', () => {
  beforeEach(async () => {
    shared.close.mockResolvedValue(undefined);
    // sayHello is mocked at module scope to resolve, so let it reject early via SecureChannel
    // connect instead — same "closes the transport on failure" shape as the test above.
    shared.connect.mockRejectedValue(new Error('connect failed'));
    vi.spyOn(crypto.subtle, 'exportKey').mockResolvedValue({} as JsonWebKey);
    const { SecureChannel } = await import('@aasis21/weft-shared');
    vi.mocked(SecureChannel).mockImplementation(
      () =>
        ({
          connect: shared.connect,
          close: vi.fn(),
          send: vi.fn(),
          onEvent: vi.fn(() => vi.fn()),
          onStatus: vi.fn(() => vi.fn()),
        }) as never,
    );
  });

  it('builds a WebSocket from the descriptor url (channelId appended at connect time) and hands it to createRelayTransport', async () => {
    const { pairStation } = await import('../weftClient');
    const { createRelayTransport, parsePairingPayload } = await import('@aasis21/weft-shared');

    const fakeSocket = {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      send: vi.fn(),
      close: vi.fn(),
      readyState: 0,
    };
    const WebSocketMock = vi.fn(() => fakeSocket);
    vi.stubGlobal('WebSocket', WebSocketMock);

    const fakeTransport = {
      connect: vi.fn(),
      publish: vi.fn(),
      subscribe: vi.fn(() => vi.fn()),
      close: shared.close,
    };
    vi.mocked(createRelayTransport).mockReturnValue(fakeTransport as never);

    // Descriptor carries only the relay's base URL now — no channelId baked in, symmetric with
    // the Supabase descriptor. weftClient's devtunnel branch appends `?channelId=` at socket
    // construction time (same helper the extension side uses in transportFactory.mjs).
    vi.mocked(parsePairingPayload).mockReturnValueOnce({
      pairVersion: 2, channelId: 'channel-relay', publicKeyB64: 'laptop-public-key', kind: 'listener',
      transport: { kind: 'devtunnel', url: 'wss://example.devtunnels.ms' },
    });
    await expect(pairStation('qr')).rejects.toThrow('connect failed');

    expect(WebSocketMock).toHaveBeenCalledWith('wss://example.devtunnels.ms?channelId=channel-relay');
    expect(createRelayTransport).toHaveBeenCalledWith({
      socket: fakeSocket,
      channelId: 'channel-relay',
    });
    // Failed handshake must still close the transport it opened (same as the local-transport case).
    expect(shared.close).toHaveBeenCalledTimes(1);

    vi.unstubAllGlobals();
  });

  it('preserves any pre-existing query string on the descriptor URL when appending channelId', async () => {
    const { pairStation } = await import('../weftClient');
    const { createRelayTransport, parsePairingPayload } = await import('@aasis21/weft-shared');

    const fakeSocket = {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      send: vi.fn(),
      close: vi.fn(),
      readyState: 0,
    };
    const WebSocketMock = vi.fn(() => fakeSocket);
    vi.stubGlobal('WebSocket', WebSocketMock);

    vi.mocked(createRelayTransport).mockReturnValue({
      connect: vi.fn(),
      publish: vi.fn(),
      subscribe: vi.fn(() => vi.fn()),
      close: shared.close,
    } as never);

    vi.mocked(parsePairingPayload).mockReturnValueOnce({
      pairVersion: 2, channelId: 'chan-2', publicKeyB64: 'laptop-public-key', kind: 'listener',
      transport: { kind: 'devtunnel', url: 'wss://example.devtunnels.ms/?token=abc' },
    });
    await expect(pairStation('qr')).rejects.toThrow('connect failed');

    // `&channelId=…` (not `?channelId=…`) since the URL already has a `?token=` — guards against
    // the naive concat breaking any future relay that ships a token or path param alongside.
    expect(WebSocketMock).toHaveBeenCalledWith('wss://example.devtunnels.ms/?token=abc&channelId=chan-2');

    vi.unstubAllGlobals();
  });
});
