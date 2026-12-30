import { describe, expect, it } from "vitest";
import katex from "katex";
import { escapeHtml, formatInline, renderAnswerHtml } from "../frontend/answer-format.js";

describe("desktop answer-format", () => {
  it("renders inline and display LaTeX formulas via KaTeX without breaking on * or _", () => {
    const html = renderAnswerHtml(
      [
        "Сложность алгоритма: $O(n * \\log n)$ и индекс $a_i + b_j$.",
        "Альтернативно: \\(E = mc^2\\).",
        "",
        "$$",
        "\\int_0^1 x^2 \\, dx = \\frac{1}{3}",
        "$$",
        "",
        "\\[",
        "a^2 + b^2 = c^2",
        "\\]",
      ].join("\n"),
      katex,
    );

    expect(html).toContain('class="math-inline"');
    expect(html).toContain('class="math-block"');
    expect(html).toContain('class="katex"');
    // Must NOT turn * or _ inside formulas into <em>
    expect(html).not.toContain("<em>");
  });

  it("protects currency amounts like $100 and $5 - $10 from being treated as LaTeX", () => {
    const html = formatInline("Цена от $5 - $10, а тариф $100 или $5-$10 в месяц.", katex);
    expect(html).not.toContain("katex");
    expect(html).not.toContain("math-inline");
    expect(html).toContain("$5 - $10");
    expect(html).toContain("$100");
    expect(html).toContain("$5-$10");
  });

  it("parses fenced code blocks and inline code before markdown and math", () => {
    const input = [
      "Используй `const x = $a * b$;` в коде:",
      "```ts",
      "# not a heading",
      "- not a list",
      "const price = `$10 * 2`;",
      "const tag = '<script>alert(1)</script>';",
      "```",
    ].join("\n");

    const html = renderAnswerHtml(input, katex);
    expect(html).toContain('<code>const x = $a * b$;</code>');
    expect(html).toContain('<pre><code class="language-ts">');
    expect(html).not.toContain("<h3>");
    expect(html).not.toContain("<ul>");
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
  });

  it("supports headings, blockquotes, nested lists, escapes, and tables", () => {
    const input = [
      "## План",
      "> Цитата с **жирным** и \\*экранированием\\* и \\$50",
      "",
      "- Пункт 1",
      "  - Подпункт 1.1",
      "  - Подпункт 1.2",
      "- Пункт 2",
      "",
      "| Ключ | Значение |",
      "| --- | --- |",
      "| `a_b_c` | $x + y$ |",
    ].join("\n");

    const html = renderAnswerHtml(input, katex);
    expect(html).toContain("<h3>План</h3>");
    expect(html).toContain("<blockquote>");
    expect(html).toContain("<strong>жирным</strong>");
    expect(html).toContain("*экранированием*");
    expect(html).toContain("$50");
    expect(html).toContain("<ul><li>Пункт 1<ul><li>Подпункт 1.1</li><li>Подпункт 1.2</li></ul></li><li>Пункт 2</li></ul>");
    expect(html).toContain("<table><thead><tr><th>Ключ</th><th>Значение</th></tr></thead>");
    expect(html).toContain("<code>a_b_c</code>");
    expect(html).toContain('class="katex"');
  });

  it("escapes raw HTML to prevent XSS and preserves snake_case identifiers", () => {
    const html = renderAnswerHtml(
      'Опасный <img src=x onerror=alert(1)> и <script>evil()</script> и имя my_var_name и "кавычки".',
      katex,
    );
    expect(html).not.toContain("<img");
    expect(html).not.toContain("<script");
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(html).toContain("my_var_name");
    expect(html).not.toContain("<em>var</em>");
    expect(escapeHtml(`"a'b&c<>`)).toBe("&quot;a&#39;b&amp;c&lt;&gt;");
  });

  it("falls back gracefully when KaTeX is unavailable", () => {
    const html = renderAnswerHtml("Формула $x^2 + 1$ без katex", undefined);
    expect(html).toContain("math-fallback");
    expect(html).toContain("x^2 + 1");
  });

  it("does not swallow trailing text or second formula when $$...$$ or \\[...\\] has text on the same line", () => {
    const input = [
      "$$E = mc^2$$ — где $m$ — масса.",
      "\\[x = 1\\] (по условию).",
      "$$a$$ + $$b$$",
      "Следующая строка должна сохраниться.",
    ].join("\n");

    const html = renderAnswerHtml(input, katex);
    expect(html).toContain("— где ");
    expect(html).toContain("— масса.");
    expect(html).toContain("(по условию).");
    expect(html).toContain(" + ");
    expect(html).toContain("Следующая строка должна сохраниться.");
    expect((html.match(/class="katex"/g) ?? []).length).toBeGreaterThanOrEqual(5);
  });
});
