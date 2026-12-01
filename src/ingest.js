// Turns an uploaded file into plain-text study notes.
// Text-based formats are extracted locally (free); images and scanned PDFs are
// transcribed by Claude once at upload time so daily generation only uses text.
const fs = require('fs');
const path = require('path');

const SUPPORTED = ['.pdf', '.png', '.jpg', '.jpeg', '.webp', '.gif', '.pptx', '.docx', '.txt', '.md'];
const IMAGE_EXT = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif' };

function decodeXml(s) {
  return s
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n))
    .replace(/&amp;/g, '&');
}

async function extractPptx(buffer) {
  const JSZip = require('jszip');
  const zip = await JSZip.loadAsync(buffer);
  const num = (p) => parseInt(p.match(/(\d+)\.xml$/)[1], 10);
  const slides = Object.keys(zip.files).filter((p) => /^ppt\/slides\/slide\d+\.xml$/.test(p)).sort((a, b) => num(a) - num(b));
  const out = [];
  for (const p of slides) {
    const n = num(p);
    const xml = await zip.file(p).async('string');
    const paras = xml.split(/<\/a:p>/).map((chunk) => {
      const runs = [...chunk.matchAll(/<a:t>([\s\S]*?)<\/a:t>/g)].map((m) => decodeXml(m[1]));
      return runs.join('');
    }).filter((t) => t.trim());
    let notes = '';
    const notesFile = zip.file(`ppt/notesSlides/notesSlide${n}.xml`);
    if (notesFile) {
      const nx = await notesFile.async('string');
      notes = [...nx.matchAll(/<a:t>([\s\S]*?)<\/a:t>/g)].map((m) => decodeXml(m[1])).join(' ').trim();
    }
    out.push(`[Slide ${n}]\n${paras.join('\n')}${notes ? `\n(Speaker notes: ${notes})` : ''}`);
  }
  return out.join('\n\n');
}

async function extractPdf(buffer) {
  const { PDFParse } = require('pdf-parse');
  const parser = new PDFParse({ data: new Uint8Array(buffer) });
  try {
    const result = await parser.getText();
    const pages = Array.isArray(result.pages) ? result.pages : [];
    let text;
    if (pages.length) {
      text = pages.map((p, i) => `[Page ${p.num || i + 1}]\n${(p.text || '').trim()}`).join('\n\n');
    } else {
      text = result.text || '';
    }
    return { text, pageCount: result.total || pages.length || 0 };
  } finally {
    await parser.destroy();
  }
}

function prepareImage(filePath, nativeImage) {
  // Shrink big photos so they fit the API's image limits and cost fewer tokens.
  let img = nativeImage.createFromPath(filePath);
  if (img.isEmpty()) throw new Error('Could not read image: ' + path.basename(filePath));
  const { width, height } = img.getSize();
  const maxSide = 1800;
  if (Math.max(width, height) > maxSide) {
    img = width >= height ? img.resize({ width: maxSide, quality: 'best' }) : img.resize({ height: maxSide, quality: 'best' });
  }
  return img.toJPEG(85).toString('base64');
}

/**
 * @returns {Promise<{text: string, method: string}>}
 */
async function ingestFile(filePath, { ai, nativeImage }) {
  const ext = path.extname(filePath).toLowerCase();
  if (!SUPPORTED.includes(ext)) throw new Error(`Unsupported file type: ${ext || 'unknown'}`);
  const name = path.basename(filePath);

  if (ext === '.txt' || ext === '.md') {
    return { text: fs.readFileSync(filePath, 'utf8'), method: 'text' };
  }
  if (ext === '.docx') {
    const mammoth = require('mammoth');
    const { value } = await mammoth.extractRawText({ path: filePath });
    return { text: value, method: 'docx' };
  }
  if (ext === '.pptx') {
    return { text: await extractPptx(fs.readFileSync(filePath)), method: 'pptx' };
  }
  if (IMAGE_EXT[ext]) {
    const data = prepareImage(filePath, nativeImage);
    const text = await ai.transcribe({ kind: 'image', mediaType: 'image/jpeg', data, name });
    return { text, method: 'vision' };
  }
  if (ext === '.pdf') {
    const buffer = fs.readFileSync(filePath);
    let extracted = { text: '', pageCount: 0 };
    try { extracted = await extractPdf(buffer); } catch (_) { /* vision will read it */ }
    // Lecture PDFs are often typed skeletons with the real content (worked solutions, annotations,
    // diagrams) handwritten on top, which text extraction can't see. So read every page visually
    // (cheap model, ~0.2¢ per lecture) and pass the typed text along to help with accuracy.
    const fitsVision = buffer.length <= 30 * 1024 * 1024 && (extracted.pageCount || 0) <= 100;
    if (fitsVision) {
      try {
        const text = await ai.transcribe({ kind: 'pdf', data: buffer.toString('base64'), name, textHint: extracted.text });
        if (text && text.trim().length > 50) return { text, method: 'pdf-vision' };
      } catch (e) {
        if (!extracted.text.trim()) throw e; // nothing to fall back on
      }
    }
    const letters = extracted.text.replace(/\[Page \d+\]/g, '').replace(/\s+/g, '').length;
    if (letters > 50) return { text: extracted.text, method: 'pdf-text', warning: 'Only typed text was captured (handwriting could not be read).' };
    throw new Error(`${name}: could not read this PDF${fitsVision ? '' : ' (over 100 pages or 30 MB; split it into smaller files)'}.`);
  }
  throw new Error(`Unsupported file type: ${ext}`);
}

module.exports = { ingestFile, SUPPORTED };
