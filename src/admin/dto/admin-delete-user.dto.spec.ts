import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { AdminDeleteUserDto } from './admin-delete-user.dto';

describe('AdminDeleteUserDto', () => {
  it.each([
    ['missing', {}],
    ['invalid', { confirmEmail: 'not-an-email' }],
    ['non-string', { confirmEmail: 123 }],
  ])('rejects a confirmation email that is %s', (_label, body) => {
    const dto = plainToInstance(AdminDeleteUserDto, body);
    const errors = validateSync(dto);
    expect(errors).toHaveLength(1);
    expect(errors[0]?.property).toBe('confirmEmail');
    expect(errors[0]?.constraints).toHaveProperty('isEmail');
  });

  it('accepts a valid email from the request body', () => {
    const confirmEmail = 'Example@example.com';
    const dto = plainToInstance(AdminDeleteUserDto, { confirmEmail });
    expect(validateSync(dto)).toEqual([]);
    expect(dto.confirmEmail).toBe(confirmEmail);
  });
});
