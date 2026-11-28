type CalcErrorCode = 'INVALID' | 'DIV_ZERO' | 'NAN' | 'UNSUPPORTED';

class CalcError extends Error {
  code: CalcErrorCode;

  constructor(code: CalcErrorCode, message?: string) {
    super(message ?? code);
    this.code = code;
  }
}

type Token =
  | { type: 'number'; value: number }
  | { type: 'ident'; value: string }
  | { type: 'op'; value: '+' | '-' | '*' | '/' | '%' | '^' }
  | { type: 'paren'; value: '(' | ')' }
  | { type: 'comma' };

type Node =
  | { kind: 'number'; value: number }
  | { kind: 'constant'; value: number }
  | { kind: 'variable' }
  | { kind: 'unary'; op: '+' | '-'; expr: Node }
  | { kind: 'binary'; op: '+' | '-' | '*' | '/' | '%' | '^'; left: Node; right: Node }
  | { kind: 'func'; name: string; args: Node[] };

type CalcResult =
  | { kind: 'idle'; message: string }
  | { kind: 'ok'; message: string }
  | { kind: 'warn'; message: string }
  | { kind: 'error'; message: string };

const EPS = 1e-10;

function isNearlyZero(value: number, eps = EPS) {
  return Math.abs(value) <= eps;
}

function toDisplayNumber(value: number) {
  if (!Number.isFinite(value)) {
    throw new CalcError('NAN');
  }
  if (value === 0) {
    return '0';
  }
  return Number(value.toPrecision(12)).toString();
}

function tokenize(input: string): Token[] {
  const text = input.replace(/π/gi, 'pi');
  const tokens: Token[] = [];
  let index = 0;

  while (index < text.length) {
    const char = text[index];
    if (/\s/.test(char)) {
      index += 1;
      continue;
    }

    if (/[+\-*/%^]/.test(char)) {
      tokens.push({ type: 'op', value: char as Extract<Token, { type: 'op' }>['value'] });
      index += 1;
      continue;
    }

    if (char === '(' || char === ')') {
      tokens.push({ type: 'paren', value: char });
      index += 1;
      continue;
    }

    if (char === ',') {
      tokens.push({ type: 'comma' });
      index += 1;
      continue;
    }

    if (/\d|\./.test(char)) {
      let end = index + 1;
      while (end < text.length && /[\d.]/.test(text[end])) {
        end += 1;
      }
      // An e without exponent digits is Euler's constant (e.g. 2e).
      const exponent = text.slice(end).match(/^[eE][+-]?\d+/);
      if (exponent) end += exponent[0].length;
      const numText = text.slice(index, end);
      const value = Number(numText);
      if (!Number.isFinite(value)) {
        throw new CalcError('INVALID');
      }
      tokens.push({ type: 'number', value });
      index = end;
      continue;
    }

    if (/[A-Za-z_]/.test(char)) {
      let end = index + 1;
      while (end < text.length && /[A-Za-z0-9_]/.test(text[end])) {
        end += 1;
      }
      tokens.push({ type: 'ident', value: text.slice(index, end).toLowerCase() });
      index = end;
      continue;
    }

    throw new CalcError('INVALID');
  }

  return tokens;
}

class Parser {
  private readonly tokens: Token[];
  private cursor = 0;

  constructor(tokens: Token[]) {
    this.tokens = tokens;
  }

  parse(): Node {
    const node = this.parseExpression();
    if (!this.isEnd()) {
      throw new CalcError('INVALID');
    }
    return node;
  }

  private parseExpression(): Node {
    let node = this.parseTerm();
    while (true) {
      const token = this.peek();
      if (!token || token.type !== 'op' || (token.value !== '+' && token.value !== '-')) {
        return node;
      }
      this.next();
      const right = this.parseTerm();
      node = { kind: 'binary', op: token.value, left: node, right };
    }
  }

  private parseTerm(): Node {
    let node = this.parseUnary();
    while (true) {
      const token = this.peek();
      const implicitProduct = token && (token.type === 'ident' || (token.type === 'paren' && token.value === '('));
      if (!implicitProduct && (!token || token.type !== 'op' || (token.value !== '*' && token.value !== '/' && token.value !== '%'))) {
        return node;
      }
      if (!implicitProduct) this.next();
      const right = this.parseUnary();
      node = { kind: 'binary', op: implicitProduct ? '*' : (token as Extract<Token, { type: 'op' }>).value, left: node, right };
    }
  }

  private parseUnary(): Node {
    const token = this.peek();
    if (token && token.type === 'op' && (token.value === '+' || token.value === '-')) {
      this.next();
      return { kind: 'unary', op: token.value, expr: this.parseUnary() };
    }
    return this.parsePower();
  }

  private parsePower(): Node {
    let node = this.parsePrimary();
    const token = this.peek();
    if (token && token.type === 'op' && token.value === '^') {
      this.next();
      const right = this.parseUnary();
      node = { kind: 'binary', op: '^', left: node, right };
    }
    return node;
  }

  private parsePrimary(): Node {
    const token = this.next();
    if (!token) {
      throw new CalcError('INVALID');
    }

    if (token.type === 'number') {
      return { kind: 'number', value: token.value };
    }

    if (token.type === 'ident') {
      if (token.value === 'x') {
        return { kind: 'variable' };
      }
      if (token.value === 'pi') {
        return { kind: 'constant', value: Math.PI };
      }
      if (token.value === 'e') {
        return { kind: 'constant', value: Math.E };
      }

      const maybeParen = this.peek();
      if (!maybeParen || maybeParen.type !== 'paren' || maybeParen.value !== '(') {
        throw new CalcError('INVALID');
      }
      this.next(); // (
      const args: Node[] = [];
      const close = this.peek();
      if (!close || close.type !== 'paren' || close.value !== ')') {
        while (true) {
          args.push(this.parseExpression());
          const separator = this.peek();
          if (separator && separator.type === 'comma') {
            this.next();
            continue;
          }
          break;
        }
      }

      const endParen = this.next();
      if (!endParen || endParen.type !== 'paren' || endParen.value !== ')') {
        throw new CalcError('INVALID');
      }
      return { kind: 'func', name: token.value, args };
    }

    if (token.type === 'paren' && token.value === '(') {
      const node = this.parseExpression();
      const endParen = this.next();
      if (!endParen || endParen.type !== 'paren' || endParen.value !== ')') {
        throw new CalcError('INVALID');
      }
      return node;
    }

    throw new CalcError('INVALID');
  }

  private peek() {
    return this.tokens[this.cursor];
  }

  private next() {
    const token = this.tokens[this.cursor];
    this.cursor += 1;
    return token;
  }

  private isEnd() {
    return this.cursor >= this.tokens.length;
  }
}

function applyFunction(name: string, args: number[]) {
  const ensureArity = (min: number, max = min) => {
    if (args.length < min || args.length > max) {
      throw new CalcError('INVALID');
    }
  };

  switch (name) {
    case 'log': {
      if (args.length === 1) {
        if (args[0] <= 0) {
          throw new CalcError('NAN');
        }
        return Math.log10(args[0]);
      }
      ensureArity(2, 2);
      const [value, base] = args;
      if (value <= 0 || base <= 0 || isNearlyZero(base - 1)) {
        throw new CalcError('NAN');
      }
      return Math.log(value) / Math.log(base);
    }
    case 'ln':
      ensureArity(1);
      if (args[0] <= 0) {
        throw new CalcError('NAN');
      }
      return Math.log(args[0]);
    case 'lg':
      ensureArity(1);
      if (args[0] <= 0) {
        throw new CalcError('NAN');
      }
      return Math.log10(args[0]);
    case 'sqrt':
      ensureArity(1);
      if (args[0] < 0) {
        throw new CalcError('NAN');
      }
      return Math.sqrt(args[0]);
    case 'abs':
      ensureArity(1);
      return Math.abs(args[0]);
    default:
      throw new CalcError('INVALID');
  }
}

function evaluate(node: Node, xValue?: number): number {
  switch (node.kind) {
    case 'number':
      return node.value;
    case 'constant':
      return node.value;
    case 'variable':
      if (typeof xValue !== 'number' || !Number.isFinite(xValue)) {
        throw new CalcError('INVALID');
      }
      return xValue;
    case 'unary': {
      const value = evaluate(node.expr, xValue);
      return node.op === '-' ? -value : value;
    }
    case 'binary': {
      const left = evaluate(node.left, xValue);
      const right = evaluate(node.right, xValue);
      switch (node.op) {
        case '+':
          return left + right;
        case '-':
          return left - right;
        case '*':
          return left * right;
        case '/':
          if (right === 0) {
            throw new CalcError('DIV_ZERO');
          }
          return left / right;
        case '%':
          if (right === 0) {
            throw new CalcError('DIV_ZERO');
          }
          return left % right;
        case '^': {
          const result = left ** right;
          if (!Number.isFinite(result) || Number.isNaN(result)) {
            throw new CalcError('NAN');
          }
          return result;
        }
        default:
          throw new CalcError('INVALID');
      }
    }
    case 'func': {
      const values = node.args.map(arg => evaluate(arg, xValue));
      const result = applyFunction(node.name, values);
      if (!Number.isFinite(result) || Number.isNaN(result)) {
        throw new CalcError('NAN');
      }
      return result;
    }
    default:
      throw new CalcError('INVALID');
  }
}

function containsVariable(node: Node): boolean {
  switch (node.kind) {
    case 'variable':
      return true;
    case 'unary':
      return containsVariable(node.expr);
    case 'binary':
      return containsVariable(node.left) || containsVariable(node.right);
    case 'func':
      return node.args.some(containsVariable);
    default:
      return false;
  }
}

const MAX_POLYNOMIAL_DEGREE = 64;
type Poly = number[]; // ascending powers
function trimPoly(poly: Poly): Poly {
  while (poly.length > 1 && poly[poly.length - 1] === 0) poly.pop();
  return poly;
}
function polyAdd(a: Poly, b: Poly): Poly {
  return trimPoly(Array.from({ length: Math.max(a.length, b.length) }, (_, i) => (a[i] ?? 0) + (b[i] ?? 0)));
}
function polySub(a: Poly, b: Poly): Poly {
  return trimPoly(Array.from({ length: Math.max(a.length, b.length) }, (_, i) => (a[i] ?? 0) - (b[i] ?? 0)));
}
function polyMul(a: Poly, b: Poly): Poly {
  if (a.length + b.length - 2 > MAX_POLYNOMIAL_DEGREE) throw new CalcError('UNSUPPORTED');
  const out = Array(a.length + b.length - 1).fill(0);
  for (let i = 0; i < a.length; i += 1) for (let j = 0; j < b.length; j += 1) out[i + j] += a[i] * b[j];
  return trimPoly(out);
}
function polyPow(base: Poly, exponent: number): Poly | null {
  if (!Number.isSafeInteger(exponent) || exponent < 0) return null;
  if ((base.length - 1) * exponent > MAX_POLYNOMIAL_DEGREE) throw new CalcError('UNSUPPORTED');
  let result = [1];
  let power = base;
  let remaining = exponent;
  while (remaining > 0) {
    if (remaining % 2 === 1) result = polyMul(result, power);
    remaining = Math.floor(remaining / 2);
    if (remaining) power = polyMul(power, power);
  }
  return result;
}
function toPolynomial(node: Node): Poly | null {
  if (!containsVariable(node)) return [evaluate(node)];
  switch (node.kind) {
    case 'variable': return [0, 1];
    case 'unary': {
      const inner = toPolynomial(node.expr);
      return inner && (node.op === '-' ? inner.map(value => -value) : inner);
    }
    case 'binary': {
      const left = toPolynomial(node.left);
      const right = toPolynomial(node.right);
      if (!left || !right) return null;
      switch (node.op) {
        case '+': return polyAdd(left, right);
        case '-': return polySub(left, right);
        case '*': return polyMul(left, right);
        case '/':
          if (right.length !== 1) return null;
          if (right[0] === 0) throw new CalcError('DIV_ZERO');
          return left.map(value => value / right[0]);
        case '^': return right.length === 1 ? polyPow(left, right[0]) : null;
        default: return null;
      }
    }
    default: return null;
  }
}
function dedupeRoots(roots: number[], tolerance = 1e-6) {
  const sorted = [...roots].sort((a, b) => a - b);
  return sorted.filter((root, i) => i === 0 || Math.abs(root - sorted[i - 1]) > tolerance);
}
function evalPoly(poly: Poly, x: number) {
  let value = 0;
  let magnitude = 0;
  for (let i = poly.length - 1; i >= 0; i -= 1) {
    value = value * x + poly[i];
    magnitude = magnitude * Math.abs(x) + Math.abs(poly[i]);
  }
  return { value, tolerance: magnitude * Number.EPSILON * poly.length * 16 };
}
function isolatePolynomialRoots(poly: Poly): number[] {
  const degree = poly.length - 1;
  if (degree === 1) return [-poly[0] / poly[1]];
  const leading = Math.abs(poly[degree]);
  // Fujiwara's bound: all real roots are inside [-bound, bound].
  const bound = Math.max(1, 2 * Math.max(...poly.slice(0, -1).map((value, i) => value === 0 ? 0
    : Math.exp((Math.log(Math.abs(value)) - Math.log(leading)) / (degree - i)))));
  if (!Number.isFinite(bound) || bound > 1e8) throw new CalcError('UNSUPPORTED');
  const derivative = poly.slice(1).map((coefficient, i) => coefficient * (i + 1));
  const critical = isolatePolynomialRoots(derivative).filter(root => root > -bound && root < bound);
  const points = [-bound, ...critical, bound];
  const roots: number[] = [];
  const values = points.map(point => evalPoly(poly, point));
  for (let i = 1; i < points.length - 1; i += 1) {
    // Every even/multiple root is a root of the derivative. This detects it
    // without relying on sampled sign changes.
    if (Math.abs(values[i].value) <= values[i].tolerance) roots.push(points[i]);
  }
  for (let i = 0; i + 1 < points.length; i += 1) {
    if (Math.abs(values[i].value) <= values[i].tolerance || Math.abs(values[i + 1].value) <= values[i + 1].tolerance) continue;
    if (Math.sign(values[i].value) === Math.sign(values[i + 1].value)) continue;
    let left = points[i];
    let right = points[i + 1];
    const sign = Math.sign(values[i].value);
    for (let iteration = 0; iteration < 110; iteration += 1) {
      const mid = left + (right - left) / 2;
      if (mid === left || mid === right) break;
      const value = evalPoly(poly, mid).value;
      if (value === 0) { left = mid; right = mid; break; }
      if (Math.sign(value) === sign) left = mid;
      else right = mid;
    }
    roots.push(left + (right - left) / 2);
  }
  return dedupeRoots(roots, Number.EPSILON * Math.max(1, bound) * 16);
}
function solvePolynomial(poly: Poly): { status: 'infinite' | 'none' | 'roots'; roots?: number[] } {
  trimPoly(poly);
  if (poly.some(value => !Number.isFinite(value))) throw new CalcError('NAN');
  const scale = Math.max(...poly.map(Math.abs)) || 1;
  const normalized = poly.map(value => value / scale);
  const degree = poly.length - 1;
  const [c0, c1, c2] = normalized;
  if (degree === 0) return c0 === 0 ? { status: 'infinite' } : { status: 'none' };
  if (degree === 1) return { status: 'roots', roots: [-c0 / c1] };
  if (degree > 2) {
    const roots = isolatePolynomialRoots(normalized);
    return roots.length ? { status: 'roots', roots } : { status: 'none' };
  }
  const delta = c1 * c1 - 4 * c2 * c0;
  const tolerance = Number.EPSILON * (Math.abs(c1 * c1) + Math.abs(4 * c2 * c0)) * 4;
  if (delta < -tolerance) return { status: 'none' };
  if (Math.abs(delta) <= tolerance) return { status: 'roots', roots: [-c1 / (2 * c2)] };
  const q = -0.5 * (c1 + (c1 >= 0 ? Math.sqrt(delta) : -Math.sqrt(delta)));
  return { status: 'roots', roots: dedupeRoots([q / c2, c0 / q], Number.EPSILON * 8) };
}

function safeEvaluate(node: Node, x: number): number | null {
  try {
    const value = evaluate(node, x);
    if (!Number.isFinite(value) || Number.isNaN(value)) {
      return null;
    }
    return value;
  } catch {
    return null;
  }
}

function bisection(node: Node, left: number, right: number) {
  let l = left;
  let r = right;
  let fl = safeEvaluate(node, l);
  const fr = safeEvaluate(node, r);
  if (fl == null || fr == null) {
    return null;
  }
  if (Math.sign(fl) === Math.sign(fr)) {
    return null;
  }
  const valueTolerance = Math.min(Math.abs(fl), Math.abs(fr)) * 1e-9;

  for (let i = 0; i < 80; i += 1) {
    const mid = (l + r) / 2;
    const fm = safeEvaluate(node, mid);
    if (fm == null) {
      return null;
    }
    if (Math.abs(fm) <= valueTolerance) {
      return mid;
    }
    if (Math.abs(r - l) <= Number.EPSILON * Math.max(1, Math.abs(mid)) * 8) return null;
    if (Math.sign(fl) !== Math.sign(fm)) {
      r = mid;
    } else {
      l = mid;
      fl = fm;
    }
  }

  const final = (l + r) / 2;
  const check = safeEvaluate(node, final);
  if (check == null || !Number.isFinite(check) || Math.abs(check) > valueTolerance) {
    return null;
  }
  return final;
}

function solveNumerically(node: Node, start: number, end: number) {
  const roots: number[] = [];
  const step = (end - start) / 4000;
  let prevX = start;
  let prevY = safeEvaluate(node, prevX);

  if (prevY === 0) {
    roots.push(prevX);
  }

  for (let index = 1; index <= 4000; index += 1) {
    const x = index === 4000 ? end : start + index * step;
    const y = safeEvaluate(node, x);
    if (y === 0) {
      roots.push(x);
    }

    if (prevY != null && y != null && Math.sign(prevY) !== Math.sign(y)) {
      const root = bisection(node, prevX, x);
      if (typeof root === 'number') {
        roots.push(root);
      }
    }
    prevX = x;
    prevY = y;
  }

  return dedupeRoots(roots);
}

function mapCalcError(error: unknown) {
  if (error instanceof CalcError) {
    if (error.code === 'UNSUPPORTED') return '超出可靠求解范围：支持64次以内实多项式，高次方程根界限需不超过1亿；请简化或调整单位';
    if (error.code === 'DIV_ZERO') {
      return '除数不能为零';
    }
    if (error.code === 'NAN') {
      return 'NaN';
    }
    return '式子不合法';
  }
  return '式子不合法';
}

function parseExpression(expression: string) {
  const tokens = tokenize(expression);
  if (tokens.length === 0) {
    throw new CalcError('INVALID');
  }
  const parser = new Parser(tokens);
  return parser.parse();
}

export function calculate(input: string, searchRange: { min: number; max: number } = { min: -1000, max: 1000 }): CalcResult {
  if (input.length > 4096) return { kind: 'error', message: '表达式过长（最多4096个字符）' };
  const text = input.trim();
  if (!text) {
    return { kind: 'idle', message: '请输入表达式或一元方程（例如：2*(3+4) 或 x^2-5x+6=0）' };
  }

  try {
    const equalCount = (text.match(/=/g) || []).length;
    if (equalCount === 0) {
      const node = parseExpression(text);
      if (containsVariable(node)) {
        return { kind: 'warn', message: '表达式包含 x，请输入一元方程（含 =）' };
      }
      const value = evaluate(node);
      return { kind: 'ok', message: toDisplayNumber(value) };
    }

    if (equalCount !== 1) {
      throw new CalcError('INVALID');
    }

    const [leftText, rightText] = text.split('=');
    if (!leftText?.trim() || !rightText?.trim()) {
      throw new CalcError('INVALID');
    }

    const left = parseExpression(leftText);
    const right = parseExpression(rightText);
    const equation = { kind: 'binary', op: '-', left, right } as const;

    if (!containsVariable(equation)) {
      const value = evaluate(equation);
      return isNearlyZero(value)
        ? { kind: 'ok', message: '恒等式：任意实数都是解' }
        : { kind: 'warn', message: '无解' };
    }

    const poly = toPolynomial(equation);
    if (poly) {
      const solved = solvePolynomial(poly);
      if (solved.status === 'infinite') {
        return { kind: 'ok', message: '恒等式：任意实数都是解' };
      }
      if (solved.status === 'none' || !solved.roots || solved.roots.length === 0) {
        return { kind: 'warn', message: '无实数解' };
      }
      const rootText = solved.roots.map((root, idx) => `x${idx + 1}=${toDisplayNumber(root)}`).join('，');
      return { kind: 'ok', message: `方程解：${rootText}` };
    }

    if (!Number.isFinite(searchRange.min) || !Number.isFinite(searchRange.max) || searchRange.min >= searchRange.max ||
      Math.abs(searchRange.min) > 1e9 || Math.abs(searchRange.max) > 1e9) {
      return { kind: 'error', message: '近似搜索范围须为递增的有限数，端点绝对值不超过10亿' };
    }
    const numericRoots = solveNumerically(equation, searchRange.min, searchRange.max);
    if (numericRoots.length === 0) {
      return { kind: 'warn', message: `在扫描范围 [${searchRange.min}, ${searchRange.max}] 内未找到实数解；扫描不能排除遗漏的根` };
    }
    const rootText = numericRoots.map((root, idx) => `x${idx + 1}≈${toDisplayNumber(root)}`).join('，');
    return { kind: 'ok', message: `近似实数解：${rootText}` };
  } catch (error) {
    return { kind: 'error', message: mapCalcError(error) };
  }
}
