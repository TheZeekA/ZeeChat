// Safe arithmetic evaluator: tokenizer + recursive-descent parser. No eval, no Function.

import type { Tool } from "./types";

type Token =
  | { kind: "num"; value: number }
  | { kind: "id"; value: string }
  | { kind: "op"; value: string }
  | { kind: "lparen" }
  | { kind: "rparen" }
  | { kind: "comma" }
  | { kind: "end" };

const CONSTANTS: Record<string, number> = { pi: Math.PI, e: Math.E };
const FUNCTIONS: Record<string, (...a: number[]) => number> = {
  sqrt: Math.sqrt,
  sin: Math.sin,
  cos: Math.cos,
  tan: Math.tan,
  asin: Math.asin,
  acos: Math.acos,
  atan: Math.atan,
  log: Math.log10,
  log10: Math.log10,
  log2: Math.log2,
  ln: Math.log,
  exp: Math.exp,
  abs: Math.abs,
  round: Math.round,
  floor: Math.floor,
  ceil: Math.ceil,
  min: Math.min,
  max: Math.max,
  pow: Math.pow,
};

function tokenize(src: string): Token[] {
  const out: Token[] = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    if (/[0-9.]/.test(c)) {
      const m = /^(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?/.exec(src.slice(i));
      if (!m) throw new Error(`bad number at position ${i}`);
      out.push({ kind: "num", value: Number(m[0]) });
      i += m[0].length;
      continue;
    }
    if (/[a-zA-Z_]/.test(c)) {
      const m = /^[a-zA-Z_][a-zA-Z0-9_]*/.exec(src.slice(i))!;
      out.push({ kind: "id", value: m[0].toLowerCase() });
      i += m[0].length;
      continue;
    }
    if ("+-*/%^".includes(c)) {
      out.push({ kind: "op", value: c });
      i++;
      continue;
    }
    if (c === "(") out.push({ kind: "lparen" });
    else if (c === ")") out.push({ kind: "rparen" });
    else if (c === ",") out.push({ kind: "comma" });
    else throw new Error(`unexpected character "${c}"`);
    i++;
  }
  out.push({ kind: "end" });
  return out;
}

/** Guards the recursive-descent parser against a stack overflow from hostile model output. */
const MAX_DEPTH = 100;

class Parser {
  private pos = 0;
  private depth = 0;
  constructor(private tokens: Token[]) {}

  private enter() {
    if (++this.depth > MAX_DEPTH) throw new Error("expression is too deeply nested");
  }
  private leave() {
    this.depth--;
  }

  private peek(): Token {
    return this.tokens[this.pos];
  }
  private next(): Token {
    return this.tokens[this.pos++];
  }
  private isOp(v: string): boolean {
    const t = this.peek();
    return t.kind === "op" && t.value === v;
  }

  parse(): number {
    const v = this.expr();
    if (this.peek().kind !== "end") throw new Error("unexpected token after expression");
    return v;
  }

  // expr := term (('+'|'-') term)*
  private expr(): number {
    let v = this.term();
    while (this.isOp("+") || this.isOp("-")) {
      const op = (this.next() as { value: string }).value;
      const r = this.term();
      v = op === "+" ? v + r : v - r;
    }
    return v;
  }

  // term := unary (('*'|'/'|'%') unary)*
  private term(): number {
    let v = this.unary();
    while (this.isOp("*") || this.isOp("/") || this.isOp("%")) {
      const op = (this.next() as { value: string }).value;
      const r = this.unary();
      if (op === "*") v = v * r;
      else if (r === 0) throw new Error("division by zero");
      else v = op === "/" ? v / r : v % r;
    }
    return v;
  }

  // unary := ('-'|'+') unary | power
  private unary(): number {
    if (this.isOp("-")) {
      this.next();
      this.enter();
      const v = -this.unary();
      this.leave();
      return v;
    }
    if (this.isOp("+")) {
      this.next();
      this.enter();
      const v = this.unary();
      this.leave();
      return v;
    }
    return this.power();
  }

  // power := atom ('^' unary)?   (right-associative)
  private power(): number {
    const base = this.atom();
    if (this.isOp("^")) {
      this.next();
      this.enter();
      const exp = this.unary();
      this.leave();
      return Math.pow(base, exp);
    }
    return base;
  }

  private atom(): number {
    const t = this.next();
    if (t.kind === "num") return t.value;
    if (t.kind === "lparen") {
      this.enter();
      const v = this.expr();
      if (this.next().kind !== "rparen") throw new Error("expected )");
      this.leave();
      return v;
    }
    if (t.kind === "id") {
      if (this.peek().kind === "lparen") {
        this.next();
        const fn = FUNCTIONS[t.value];
        if (!fn) throw new Error(`unknown function "${t.value}"`);
        const args: number[] = [];
        if (this.peek().kind !== "rparen") {
          args.push(this.expr());
          while (this.peek().kind === "comma") {
            this.next();
            args.push(this.expr());
          }
        }
        if (this.next().kind !== "rparen") throw new Error("expected )");
        return fn(...args);
      }
      if (t.value in CONSTANTS) return CONSTANTS[t.value];
      throw new Error(`unknown identifier "${t.value}"`);
    }
    if (t.kind === "end") throw new Error("unexpected end of expression");
    throw new Error("unexpected token");
  }
}

function format(n: number): string {
  if (!Number.isFinite(n)) throw new Error("result is not a finite number");
  const s = Number(n.toPrecision(12));
  return String(s);
}

export function evaluate(expression: string): string {
  const src = expression.trim();
  if (!src) throw new Error("empty expression");
  return format(new Parser(tokenize(src)).parse());
}

export const calculatorTool: Tool = {
  definition: {
    name: "calculator",
    description:
      "Evaluate an arithmetic expression precisely. Supports + - * / % ^ ( ), unary minus, and the functions sqrt, sin, cos, tan, asin, acos, atan, log (base 10), log2, ln, exp, abs, round, floor, ceil, min, max, pow, plus the constants pi and e. Use this instead of doing arithmetic in your head.",
    parameters: {
      type: "object",
      properties: {
        expression: { type: "string", description: "The expression to evaluate, e.g. \"(1250 * 1.08) / 12\"" },
      },
      required: ["expression"],
    },
  },
  async run(args) {
    const expr = typeof args.expression === "string" ? args.expression : "";
    try {
      return evaluate(expr);
    } catch (e) {
      return `Error: ${(e as Error).message}`;
    }
  },
};
