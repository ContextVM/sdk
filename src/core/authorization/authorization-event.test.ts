import { describe, expect, test } from 'bun:test';
import {
  finalizeEvent,
  generateSecretKey,
  getPublicKey,
  type EventTemplate,
} from 'nostr-tools';
import {
  buildAuthorizationTemplate,
  checkSignedAuthorization,
  createAuthorizationRequiredError,
  createAuthorizationTag,
  getAuthorizationRequiredError,
  parseAuthorizationTag,
  verifyAuthorizationEvent,
} from './authorization-event.js';
import {
  AUTHORIZATION_REQUIRED_ERROR_CODE,
  TRANSPORT_AUTHORIZATION_KIND,
} from './constants.js';

const identityKey = generateSecretKey();
const identity = getPublicKey(identityKey);
const server = getPublicKey(generateSecretKey());
const transport = getPublicKey(generateSecretKey());
const now = 1_765_300_000;

function sign(template: EventTemplate) {
  return finalizeEvent(template, identityKey);
}

function validTemplate(overrides: Partial<EventTemplate> = {}): EventTemplate {
  return {
    ...buildAuthorizationTemplate({
      serverPubkey: server,
      transportPubkey: transport,
      lifetimeSeconds: 3600,
      now,
    }),
    ...overrides,
  };
}

const verifyOptions = {
  serverPubkey: server,
  transportPubkey: transport,
  maxLifetimeSeconds: 86_400,
  now,
};

describe('buildAuthorizationTemplate', () => {
  test('sets typ, aud, cnf and exp from the parameters', () => {
    const template = validTemplate();
    expect(template.kind).toBe(TRANSPORT_AUTHORIZATION_KIND);
    expect(template.created_at).toBe(now);
    expect(template.tags).toEqual([
      ['typ', 'cep-75'],
      ['aud', server],
      ['cnf', transport],
      ['exp', String(now + 3600)],
    ]);
  });
});

describe('verifyAuthorizationEvent', () => {
  test('accepts a valid event and returns the identity', () => {
    const event = sign(validTemplate());
    const result = verifyAuthorizationEvent(event, verifyOptions);
    expect(result).toEqual({
      ok: true,
      identity,
      exp: now + 3600,
      eventId: event.id,
      createdAt: now,
    });
  });

  const rejects: Array<
    [string, () => unknown, Partial<typeof verifyOptions>?]
  > = [
    ['a non-event value', () => ({ kind: TRANSPORT_AUTHORIZATION_KIND })],
    ['the wrong kind', () => sign(validTemplate({ kind: 1 }))],
    [
      'a missing typ tag',
      () =>
        sign(
          validTemplate({
            tags: validTemplate().tags.filter((tag) => tag[0] !== 'typ'),
          }),
        ),
    ],
    [
      'a wrong typ tag',
      () =>
        sign(
          validTemplate({
            tags: validTemplate().tags.map((tag) =>
              tag[0] === 'typ' ? ['typ', 'other'] : tag,
            ),
          }),
        ),
    ],
    [
      'two typ tags',
      () =>
        sign(
          validTemplate({
            tags: [...validTemplate().tags, ['typ', 'cep-75']],
          }),
        ),
    ],
    [
      'a tampered signature',
      () => ({ ...sign(validTemplate()), content: 'changed' }),
    ],
    [
      'another server in aud',
      () => sign(validTemplate()),
      { serverPubkey: transport },
    ],
    [
      'another transport key in cnf',
      () => sign(validTemplate()),
      { transportPubkey: server },
    ],
    [
      'two aud tags',
      () =>
        sign(
          validTemplate({
            tags: [...validTemplate().tags, ['aud', server]],
          }),
        ),
    ],
    [
      'a missing exp',
      () =>
        sign(
          validTemplate({
            tags: validTemplate().tags.filter((tag) => tag[0] !== 'exp'),
          }),
        ),
    ],
    ['an exp in the past', () => sign(validTemplate()), { now: now + 3600 }],
    [
      'a lifetime over the server maximum',
      () => sign(validTemplate()),
      { maxLifetimeSeconds: 600 },
    ],
    ['a stale created_at', () => sign(validTemplate()), { now: now + 601 }],
    [
      'a created_at beyond the clock skew',
      () => sign(validTemplate()),
      { now: now - 61 },
    ],
    [
      'a scope tag',
      () =>
        sign(
          validTemplate({
            tags: [...validTemplate().tags, ['scope', 'tools/call']],
          }),
        ),
    ],
    [
      'an unknown tag',
      () =>
        sign(validTemplate({ tags: [...validTemplate().tags, ['iat', '1']] })),
    ],
  ];

  for (const [name, makeEvent, overrides] of rejects) {
    test(`rejects ${name}`, () => {
      const result = verifyAuthorizationEvent(makeEvent(), {
        ...verifyOptions,
        ...overrides,
      });
      expect(result.ok).toBe(false);
    });
  }
});

describe('parseAuthorizationTag', () => {
  test('returns absent when there is no tag', () => {
    expect(parseAuthorizationTag([['p', server]])).toEqual({ kind: 'absent' });
  });

  test('parses a single tag', () => {
    const event = sign(validTemplate());
    const result = parseAuthorizationTag([createAuthorizationTag(event)]);
    expect(result).toEqual({
      kind: 'present',
      event: JSON.parse(JSON.stringify(event)),
    });
  });

  test('rejects more than one tag', () => {
    const tag = createAuthorizationTag(sign(validTemplate()));
    expect(parseAuthorizationTag([tag, tag]).kind).toBe('invalid');
  });

  test('rejects a value that is not JSON', () => {
    expect(parseAuthorizationTag([['authorization', '{']]).kind).toBe(
      'invalid',
    );
  });
});

describe('checkSignedAuthorization', () => {
  test('accepts the event the client requested', () => {
    const template = validTemplate();
    expect(checkSignedAuthorization(sign(template), template, identity)).toBe(
      true,
    );
  });

  test('rejects an unexpected signer', () => {
    const template = validTemplate();
    expect(checkSignedAuthorization(sign(template), template, server)).toBe(
      false,
    );
  });

  test('rejects an event whose claims were changed', () => {
    const template = validTemplate();
    const changed = sign({
      ...template,
      tags: [
        ['aud', server],
        ['cnf', transport],
        ['exp', String(now + 7200)],
      ],
    });
    expect(checkSignedAuthorization(changed, template, identity)).toBe(false);
  });
});

describe('-32044 errors', () => {
  test('round-trips reason and max_lifetime', () => {
    const response = createAuthorizationRequiredError(1, 'missing', 600);
    expect(response.error.code).toBe(AUTHORIZATION_REQUIRED_ERROR_CODE);
    expect(getAuthorizationRequiredError(response)).toEqual({
      reason: 'missing',
      max_lifetime: 600,
    });
  });

  test('treats a missing reason as missing', () => {
    expect(
      getAuthorizationRequiredError({
        error: { code: AUTHORIZATION_REQUIRED_ERROR_CODE, message: 'x' },
      }),
    ).toEqual({ reason: 'missing' });
  });

  test('ignores other errors', () => {
    expect(
      getAuthorizationRequiredError({ error: { code: -32000, message: 'x' } }),
    ).toBeUndefined();
  });
});
