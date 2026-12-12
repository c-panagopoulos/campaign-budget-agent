// Safe arithmetic evaluator for the agent's `calculate` tool (no eval).
// Grammar: expr := term (('+'|'-') term)* ; term := factor (('*'|'/'|'%') factor)* ;
//          factor := number | '-' factor | '(' expr ')' | fn '(' expr (',' expr)* ')'
// Functions: min, max, floor, ceil, round, round2, abs, sum.

const FUNCS = {
  min: (...a) => Math.min(...a),
  max: (...a) => Math.max(...a),
  floor: (x) => Math.floor(x + 1e-9),
  ceil: (x) => Math.ceil(x - 1e-9),
  round: (x) => Math.round(x),
  round2: (x) => Math.round(x * 100) / 100,
  abs: (x) => Math.abs(x),
  sum: (...a) => a.reduce((s, x) => s + x, 0),
};

function tokenize(src) {
  const tokens = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (c === ' ' || c === '\t' || c === '\n') { i += 1; continue; }
    if ('+-*/%(),'.includes(c)) { tokens.push({ t: c }); i += 1; continue; }
    if ((c >= '0' && c <= '9') || c === '.') {
      let j = i;
      while (j < src.length && ((src[j] >= '0' && src[j] <= '9') || src[j] === '.' || src[j] === '_')) j += 1;
      const n = Number(src.slice(i, j).replaceAll('_', ''));
      if (Number.isNaN(n)) throw new Error(`Bad number near "${src.slice(i, j)}"`);
      tokens.push({ t: 'num', v: n }); i = j; continue;
    }
    if ((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z')) {
      let j = i;
      while (j < src.length && /[a-zA-Z0-9_]/.test(src[j])) j += 1;
      tokens.push({ t: 'id', v: src.slice(i, j).toLowerCase() }); i = j; continue;
    }
    throw new Error(`Unexpected character "${c}"`);
  }
  return tokens;
}

export function calculate(expression) {
  if (typeof expression !== 'string' || expression.length > 500) throw new Error('Expression must be a string ≤ 500 chars');
  const tk = tokenize(expression);
  let p = 0;
  const peek = () => tk[p];
  const eat = (t) => {
    if (!tk[p] || tk[p].t !== t) throw new Error(`Expected "${t}"`);
    p += 1;
  };
  const expr = () => {
    let v = term();
    while (peek() && (peek().t === '+' || peek().t === '-')) { const op = tk[p++].t; const r = term(); v = op === '+' ? v + r : v - r; }
    return v;
  };
  const term = () => {
    let v = factor();
    while (peek() && '*/%'.includes(peek().t) && peek().t.length === 1) {
      const op = tk[p++].t; const r = factor();
      if ((op === '/' || op === '%') && r === 0) throw new Error('Division by zero');
      v = op === '*' ? v * r : op === '/' ? v / r : v % r;
    }
    return v;
  };
  const factor = () => {
    const tok = peek();
    if (!tok) throw new Error('Unexpected end of expression');
    if (tok.t === 'num') { p += 1; return tok.v; }
    if (tok.t === '-') { p += 1; return -factor(); }
    if (tok.t === '(') { p += 1; const v = expr(); eat(')'); return v; }
    if (tok.t === 'id') {
      const fn = FUNCS[tok.v];
      if (!fn) throw new Error(`Unknown function "${tok.v}"`);
      p += 1; eat('(');
      const args = [expr()];
      while (peek() && peek().t === ',') { p += 1; args.push(expr()); }
      eat(')');
      return fn(...args);
    }
    throw new Error(`Unexpected token "${tok.t}"`);
  };
  const v = expr();
  if (p !== tk.length) throw new Error('Unexpected trailing input');
  if (!Number.isFinite(v)) throw new Error('Result is not a finite number');
  return Math.round(v * 1e9) / 1e9;
}
