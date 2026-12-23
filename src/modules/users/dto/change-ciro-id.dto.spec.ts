import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { ChangeCiroIdDto } from './change-ciro-id.dto';

const parse = (ciroId: unknown) =>
  plainToInstance(
    ChangeCiroIdDto,
    { ciroId },
    { enableImplicitConversion: true },
  );

describe('ChangeCiroIdDto', () => {
  it('converts uppercase letters to lowercase', () => {
    const dto = parse('Ahmed_M1');

    expect(validateSync(dto)).toHaveLength(0);
    expect(dto.ciroId).toBe('ahmed_m1');
  });

  it.each([
    'ab',
    'a'.repeat(31),
    'ahmed m',
    'ahmed-m',
    'ahmed.m',
    'أحمد',
    undefined,
  ])('rejects %p', (value) => {
    expect(validateSync(parse(value))).not.toHaveLength(0);
  });
});
