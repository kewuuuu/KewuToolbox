import { describe, expect, it } from 'vitest';
import { calculate } from './calculator';

describe('calculator correctness', () => {
  it('solves the advertised equation with implicit products', () => {
    expect(calculate('x^2-5x+6=0')).toEqual({ kind: 'ok', message: '方程解：x1=2，x2=3' });
    expect(calculate('2(3+4)')).toEqual({ kind: 'ok', message: '14' });
    expect(calculate('2e').kind).toBe('ok');
  });
  it('supports signed exponents while retaining power precedence', () => {
    expect(calculate('2^-3')).toEqual({ kind: 'ok', message: '0.125' });
    expect(calculate('-2^2')).toEqual({ kind: 'ok', message: '-4' });
    expect(calculate('2^3^2')).toEqual({ kind: 'ok', message: '512' });
  });
  it('distinguishes small nonzero divisors from zero', () => {
    expect(calculate('1/1e-12')).toEqual({ kind: 'ok', message: '1000000000000' });
    expect(calculate('1/0')).toEqual({ kind: 'error', message: '除数不能为零' });
    expect(calculate('1e-12')).toEqual({ kind: 'ok', message: '1e-12' });
    expect(calculate('1e-12*x=1')).toEqual({ kind: 'ok', message: '方程解：x1=1000000000000' });
    expect(calculate('x^2=1e-12')).toEqual({ kind: 'ok', message: '方程解：x1=-0.000001，x2=0.000001' });
    expect(calculate('x^2=1e-16')).toEqual({ kind: 'ok', message: '方程解：x1=-1e-8，x2=1e-8' });
  });
  it('does not solve remainder equations as division or accept poles as roots', () => {
    expect(calculate('x%2=1').message).not.toBe('方程解：x1=2');
    expect(calculate('1/(x-0.1)=0').kind).toBe('warn');
    expect(calculate('1/(1e12+x)=0').kind).toBe('warn');
    expect(calculate('1e-12*(x-0.1)^3=0').message).toContain('0.1');
  });
  it('handles large powers in polynomial expressions without an unbounded linear loop', () => {
    expect(calculate('x+1^1000000000000=2')).toEqual({ kind: 'ok', message: '方程解：x1=1' });
  });

  it('isolates higher-degree repeated roots, including roots outside the old scan range', () => {
    expect(calculate('(x-0.1)^4=0')).toEqual({ kind: 'ok', message: '方程解：x1=0.1' });
    expect(calculate('(x+2)^2*(x-0.1)^4=0')).toEqual({ kind: 'ok', message: '方程解：x1=-2，x2=0.1' });
    expect(calculate('(x-2000)^4=0')).toEqual({ kind: 'ok', message: '方程解：x1=2000' });
    expect(calculate('(x-0.1)^32=0')).toEqual({ kind: 'ok', message: '方程解：x1=0.1' });
    expect(calculate('x^4+1=0').kind).toBe('warn');
    expect(calculate('x^65=0').message).toContain('64次');
  });
  it('makes the general search range explicit and validates its computational bounds', () => {
    expect(calculate('ln(x)=8', { min: 1, max: 5000 }).kind).toBe('ok');
    expect(calculate('ln(x)=8', { min: 1, max: 1000 }).message).toContain('不能排除遗漏');
    expect(calculate('ln(x)=8', { min: 1, max: Infinity }).kind).toBe('error');
  });
});
