/** Splits an ExecStart value into words. It undoes `execWord`: quotes, backslash escapes, %% and $$. */
export class ExecWordSplitter {
  private readonly words: string[] = [];
  private current = "";
  /** Whether the current word has begun. A quoted empty word is a word. */
  private begun = false;
  private quoted = false;
  private index = 0;

  constructor(private readonly value: string) {}

  split(): string[] {
    while (this.index < this.value.length) this.step();
    if (this.begun) this.words.push(this.current);
    return this.words;
  }

  private step(): void {
    const char = this.value[this.index];

    if (char === "\\" && this.index + 1 < this.value.length) this.takeEscaped();
    else if (char === '"') this.toggleQuote();
    else if (this.isDoubled(char)) this.takeDoubled(char);
    else if (!this.quoted && /\s/.test(char)) this.endWord();
    else this.add(char);
    this.index += 1;
  }

  private add(char: string): void {
    this.current += char;
    this.begun = true;
  }

  /** A backslash keeps the next character as it is. */
  private takeEscaped(): void {
    this.index += 1;
    this.add(this.value[this.index]);
  }

  private toggleQuote(): void {
    this.quoted = !this.quoted;
    this.begun = true;
  }

  /** `%%` and `$$` stand for one character. */
  private isDoubled(char: string): boolean {
    return (char === "%" || char === "$") && this.value[this.index + 1] === char;
  }

  private takeDoubled(char: string): void {
    this.add(char);
    this.index += 1;
  }

  private endWord(): void {
    if (this.begun) this.words.push(this.current);
    this.current = "";
    this.begun = false;
  }
}
