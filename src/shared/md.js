// Tiny Markdown + KaTeX renderer shared by the widget UI and PDF export.
// Math is pulled out first so Markdown processing can't mangle it.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.JarvisMD = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  function esc(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  function renderMath(tex, display, katex) {
    if (!katex) return esc(display ? `$$${tex}$$` : `$${tex}$`);
    try {
      return katex.renderToString(tex, { displayMode: display, throwOnError: false, output: 'html' });
    } catch (_) {
      return `<code>${esc(tex)}</code>`;
    }
  }

  function inline(s) {
    return s
      .replace(/`([^`]+)`/g, (_, c) => `<code>${c}</code>`)
      .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
      .replace(/(^|[^*\w])\*([^*\n]+)\*(?!\w)/g, '$1<em>$2</em>');
  }

  function render(src, katex) {
    if (src == null) return '';
    let text = String(src).replace(/\r\n/g, '\n');
    const slots = [];
    const hold = (html) => `\u0000${slots.push(html) - 1}\u0000`;

    // Fenced code blocks
    text = text.replace(/```[\w+-]*\n?([\s\S]*?)```/g, (_, code) => hold(`<pre><code>${esc(code.replace(/\n$/, ''))}</code></pre>`));
    // Escaped dollars
    text = text.replace(/\\\$/g, () => hold('$'));
    // Display math
    text = text.replace(/\$\$([\s\S]+?)\$\$/g, (_, t) => hold(renderMath(t.trim(), true, katex)));
    text = text.replace(/\\\[([\s\S]+?)\\\]/g, (_, t) => hold(renderMath(t.trim(), true, katex)));
    // Inline math
    text = text.replace(/\\\(([\s\S]+?)\\\)/g, (_, t) => hold(renderMath(t.trim(), false, katex)));
    text = text.replace(/\$([^\s$](?:[^$\n]*?[^\s$])?)\$/g, (_, t) => hold(renderMath(t, false, katex)));

    text = esc(text);

    const blocks = text.split(/\n{2,}/);
    const html = blocks.map((block) => {
      const lines = block.split('\n');
      if (lines.every((l) => /^\s*[-*•]\s+/.test(l))) {
        return '<ul>' + lines.map((l) => `<li>${inline(l.replace(/^\s*[-*•]\s+/, ''))}</li>`).join('') + '</ul>';
      }
      if (lines.every((l) => /^\s*\d+[.)]\s+/.test(l))) {
        return '<ol>' + lines.map((l) => `<li>${inline(l.replace(/^\s*\d+[.)]\s+/, ''))}</li>`).join('') + '</ol>';
      }
      const h = block.match(/^(#{1,4})\s+(.*)$/);
      if (h && lines.length === 1) return `<p class="md-h"><strong>${inline(h[2])}</strong></p>`;
      return `<p>${inline(lines.join('<br>'))}</p>`;
    }).join('');

    return html.replace(/\u0000(\d+)\u0000/g, (_, i) => slots[+i]);
  }

  return { render, esc };
});
