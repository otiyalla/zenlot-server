import {
  JsonWebTokenError,
  NotBeforeError,
  TokenExpiredError,
} from '@nestjs/jwt';
import {
  describeSocketAuthFailure,
  SocketAuthError,
} from './socket-auth-failure';

describe('describeSocketAuthFailure', () => {
  const secret = 'postgresql://admin:hunter2@db.internal';

  it.each([
    [new SocketAuthError('missing_token', secret), 'missing_token'],
    [new TokenExpiredError(secret, new Date()), 'token_expired'],
    [new NotBeforeError(secret, new Date()), 'token_not_active'],
    [new JsonWebTokenError(secret), 'token_invalid'],
    [
      Object.assign(new Error(secret), { code: 'P1001' }),
      'unexpected_error (P1001)',
    ],
    [
      Object.assign(new Error(secret), { errorCode: 'P1000' }),
      'unexpected_error (P1000)',
    ],
    [
      Object.assign(new Error(secret), { code: 'ECONNREFUSED' }),
      'unexpected_error (ECONNREFUSED)',
    ],
    [Object.assign(new Error(secret), { code: secret }), 'unexpected_error'],
    [Object.assign(new Error('x'), { name: secret }), 'unexpected_error'],
    [secret, 'unexpected_error'],
    [undefined, 'unexpected_error'],
  ])('reduces %p to a safe description', (error, expected) => {
    expect(describeSocketAuthFailure(error)).toBe(expected);
  });
});
