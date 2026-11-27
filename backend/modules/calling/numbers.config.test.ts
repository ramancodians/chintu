import { describe, expect, test } from 'bun:test';
import { isCompanyNumberBusiness } from './numbers.config';

describe('isCompanyNumberBusiness', () => {
  test('matches listed business ids only', () => {
    const env = { D10_LITE_PLIVO_COMPANY_BUSINESS_IDS: 'biz_a, biz_b' };
    expect(isCompanyNumberBusiness('biz_b', env)).toBe(true);
    expect(isCompanyNumberBusiness('biz_c', env)).toBe(false);
  });
  test('* registers every business under the company', () => {
    expect(isCompanyNumberBusiness('anything', { D10_LITE_PLIVO_COMPANY_BUSINESS_IDS: '*' })).toBe(true);
  });
  test('empty or blank entries match nothing', () => {
    expect(isCompanyNumberBusiness('', { D10_LITE_PLIVO_COMPANY_BUSINESS_IDS: ' , ' })).toBe(false);
    expect(isCompanyNumberBusiness('biz_a', {})).toBe(false);
  });
});
