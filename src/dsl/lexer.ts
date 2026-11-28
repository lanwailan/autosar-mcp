/**
 * Zero-dependency Lexer for AUTOSAR Query & Script Language (AQL).
 * Tracks exact 1-based line and column positions for clear syntax diagnostics.
 */

export type TokenType =
  | "IDENT"
  | "VAR"
  | "STRING"
  | "NUMBER"
  | "PATH"
  | "OP"
  | "PUNCT"
  | "EOF";

export interface Token {
  type: TokenType;
  value: string;
  upper: string;
  line: number;
  col: number;
}

export class AqlSyntaxError extends Error {
  constructor(
    message: string,
    public readonly line: number,
    public readonly col: number
  ) {
    super(`AQL syntax error at line ${line}, col ${col}: ${message}`);
    this.name = "AqlSyntaxError";
  }
}

const TWO_CHAR_OPS = new Set(["!=", "<>", "<=", ">=", "->"]);
const SINGLE_CHAR_OPS = new Set(["=", "<", ">", "+", "-", "*", "/", "%"]);
const PUNCTS = new Set(["(", ")", "[", "]", ",", ";", "."]);

export function tokenizeAql(source: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  let line = 1;
  let col = 1;

  const advance = (n = 1) => {
    for (let k = 0; k < n; k++) {
      if (source[i] === "\n") {
        line++;
        col = 1;
      } else {
        col++;
      }
      i++;
    }
  };

  while (i < source.length) {
    const ch = source[i];

    // Whitespace
    if (/\s/.test(ch)) {
      advance();
      continue;
    }

    // Line comment: -- ...
    if (ch === "-" && source[i + 1] === "-") {
      while (i < source.length && source[i] !== "\n") advance();
      continue;
    }

    // Block comment: /* ... */
    if (ch === "/" && source[i + 1] === "*") {
      const startLine = line;
      const startCol = col;
      advance(2);
      let closed = false;
      while (i < source.length) {
        if (source[i] === "*" && source[i + 1] === "/") {
          advance(2);
          closed = true;
          break;
        }
        advance();
      }
      if (!closed) {
        throw new AqlSyntaxError("Unterminated block comment", startLine, startCol);
      }
      continue;
    }

    const startLine = line;
    const startCol = col;

    // String literal ('...' or "...")
    if (ch === "'" || ch === '"') {
      const quote = ch;
      advance();
      let buf = "";
      let closed = false;
      while (i < source.length) {
        const c = source[i];
        if (c === "\\" && i + 1 < source.length) {
          const nxt = source[i + 1];
          if (nxt === "n") buf += "\n";
          else if (nxt === "t") buf += "\t";
          else buf += nxt;
          advance(2);
          continue;
        }
        if (c === quote) {
          // SQL doubled-quote escape: '' -> '
          if (source[i + 1] === quote) {
            buf += quote;
            advance(2);
            continue;
          }
          advance();
          closed = true;
          break;
        }
        buf += c;
        advance();
      }
      if (!closed) {
        throw new AqlSyntaxError("Unterminated string literal", startLine, startCol);
      }
      tokens.push({ type: "STRING", value: buf, upper: buf.toUpperCase(), line: startLine, col: startCol });
      continue;
    }

    // Variable ($name)
    if (ch === "$") {
      advance();
      let buf = "$";
      while (i < source.length && /[A-Za-z0-9_]/.test(source[i])) {
        buf += source[i];
        advance();
      }
      if (buf.length === 1) {
        throw new AqlSyntaxError("Expected variable name after '$'", startLine, startCol);
      }
      tokens.push({ type: "VAR", value: buf, upper: buf.toUpperCase(), line: startLine, col: startCol });
      continue;
    }

    // ARPath starting with '/' followed by an identifier char (e.g. /MyEcu/EcucValues/...)
    // Standalone '/' followed by whitespace, digit, or '(' is treated as division operator below.
    if (ch === "/" && /[A-Za-z_]/.test(source[i + 1] ?? "")) {
      let buf = "";
      while (i < source.length && /[A-Za-z0-9_/#.-]/.test(source[i])) {
        buf += source[i];
        advance();
      }
      tokens.push({ type: "PATH", value: buf, upper: buf.toUpperCase(), line: startLine, col: startCol });
      continue;
    }

    // Hex or decimal number (including negative when preceded by operator/punct/start)
    if (/[0-9]/.test(ch)) {
      let buf = "";
      if (ch === "0" && (source[i + 1] === "x" || source[i + 1] === "X")) {
        buf += "0x";
        advance(2);
        while (i < source.length && /[0-9a-fA-F]/.test(source[i])) {
          buf += source[i];
          advance();
        }
        if (buf.length <= 2) {
          throw new AqlSyntaxError("Invalid hexadecimal literal", startLine, startCol);
        }
      } else {
        while (i < source.length && /[0-9.]/.test(source[i])) {
          buf += source[i];
          advance();
        }
        // Scientific notation exponent (e.g., 1e-3, 2.5E+4)
        if (i < source.length && (source[i] === "e" || source[i] === "E")) {
          const nextCh = source[i + 1];
          const afterSign = source[i + 2];
          if (
            (nextCh && /[0-9]/.test(nextCh)) ||
            ((nextCh === "+" || nextCh === "-") && afterSign && /[0-9]/.test(afterSign))
          ) {
            buf += source[i];
            advance();
            if (source[i] === "+" || source[i] === "-") {
              buf += source[i];
              advance();
            }
            while (i < source.length && /[0-9]/.test(source[i])) {
              buf += source[i];
              advance();
            }
          }
        }
      }
      tokens.push({ type: "NUMBER", value: buf, upper: buf.toUpperCase(), line: startLine, col: startCol });
      continue;
    }

    // Two-character operators
    const two = source.slice(i, i + 2);
    if (TWO_CHAR_OPS.has(two)) {
      advance(2);
      tokens.push({ type: "OP", value: two, upper: two, line: startLine, col: startCol });
      continue;
    }

    // Single-character operators
    if (SINGLE_CHAR_OPS.has(ch)) {
      advance();
      tokens.push({ type: "OP", value: ch, upper: ch, line: startLine, col: startCol });
      continue;
    }

    // Punctuation
    if (PUNCTS.has(ch)) {
      advance();
      tokens.push({ type: "PUNCT", value: ch, upper: ch, line: startLine, col: startCol });
      continue;
    }

    // Identifier / keyword
    if (/[A-Za-z_]/.test(ch)) {
      let buf = "";
      while (i < source.length && /[A-Za-z0-9_]/.test(source[i])) {
        buf += source[i];
        advance();
      }
      tokens.push({ type: "IDENT", value: buf, upper: buf.toUpperCase(), line: startLine, col: startCol });
      continue;
    }

    throw new AqlSyntaxError(`Unexpected character '${ch}'`, startLine, startCol);
  }

  tokens.push({ type: "EOF", value: "", upper: "", line, col });
  return tokens;
}

export class TokenCursor {
  private pos = 0;

  constructor(private readonly tokens: Token[]) {}

  save(): number {
    return this.pos;
  }

  restore(pos: number): void {
    this.pos = pos;
  }

  peek(offset = 0): Token {
    return this.tokens[Math.min(this.pos + offset, this.tokens.length - 1)];
  }

  next(): Token {
    const t = this.peek();
    if (this.pos < this.tokens.length - 1) this.pos++;
    return t;
  }

  eof(): boolean {
    return this.peek().type === "EOF";
  }

  isKw(kw: string, offset = 0): boolean {
    const t = this.peek(offset);
    return t.type === "IDENT" && t.upper === kw.toUpperCase();
  }

  matchKw(kw: string): boolean {
    if (this.isKw(kw)) {
      this.next();
      return true;
    }
    return false;
  }

  expectKw(kw: string): Token {
    if (!this.isKw(kw)) {
      const t = this.peek();
      throw new AqlSyntaxError(`Expected keyword '${kw}', got '${t.value || "EOF"}'`, t.line, t.col);
    }
    return this.next();
  }

  isPunct(p: string, offset = 0): boolean {
    const t = this.peek(offset);
    return t.type === "PUNCT" && t.value === p;
  }

  matchPunct(p: string): boolean {
    if (this.isPunct(p)) {
      this.next();
      return true;
    }
    return false;
  }

  expectPunct(p: string): Token {
    if (!this.isPunct(p)) {
      const t = this.peek();
      throw new AqlSyntaxError(`Expected '${p}', got '${t.value || "EOF"}'`, t.line, t.col);
    }
    return this.next();
  }

  isOp(op: string, offset = 0): boolean {
    const t = this.peek(offset);
    return t.type === "OP" && t.value === op;
  }

  matchOp(op: string): boolean {
    if (this.isOp(op)) {
      this.next();
      return true;
    }
    return false;
  }

  expectOp(op: string): Token {
    if (!this.isOp(op)) {
      const t = this.peek();
      throw new AqlSyntaxError(`Expected operator '${op}', got '${t.value || "EOF"}'`, t.line, t.col);
    }
    return this.next();
  }

  expectIdent(label = "identifier"): Token {
    const t = this.peek();
    if (t.type !== "IDENT") {
      throw new AqlSyntaxError(`Expected ${label}, got '${t.value || "EOF"}'`, t.line, t.col);
    }
    return this.next();
  }
}
