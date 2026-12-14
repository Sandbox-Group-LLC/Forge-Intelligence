// EU AI Act Art. 50(2) — machine-readable marking for AI-generated media.
//
// Images: fal's default model (fal-ai/nano-banana-2, a Google Gemini image
// model) already embeds a C2PA manifest (JUMBF) plus IPTC
// digitalSourceType=trainedAlgorithmicMedia in XMP and a SynthID watermark.
// We serve fal's file byte-for-byte, so that marking reaches the reader. The
// risk is silent regression: a model switch (FAL_IMAGE_MODEL) to one that does
// not mark would ship unmarked images with no error. hasAiProvenanceMarking()
// is the check images.js runs on every generated image, failing closed.
//
// Video: the Remotion reel is motion graphics composited with an AI voiceover
// (OpenAI / ElevenLabs TTS) and AI music (fal Stable Audio). Decision
// (Brian, #460): an XMP tag is enough for video, no C2PA signing. We append a
// standard XMP `uuid` box (Adobe XMP spec part 3, ISO BMFF) at the END of the
// rendered MP4. Appending never moves mdat, so stco/co64 chunk offsets stay
// valid and the file plays unchanged. The append is idempotent.

// ── Images ───────────────────────────────────────────────────────────────────

const IMAGE_MARKERS = [
  Buffer.from('c2pa'),                    // C2PA JUMBF manifest-store label
  Buffer.from('trainedAlgorithmicMedia'), // IPTC DigitalSourceType (XMP), incl. composite…
];

// True when the image bytes carry a C2PA manifest or the IPTC AI source-type
// tag. Format-agnostic (JPEG APP11/APP1, PNG caBX/iTXt, WebP XMP chunk).
export function hasAiProvenanceMarking(buf) {
  if (!buf || !buf.length) return false;
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  return IMAGE_MARKERS.some((m) => b.includes(m));
}

// ── Video (ISO BMFF / MP4) ───────────────────────────────────────────────────

// Adobe XMP uuid for ISO base media files: BE7ACFCB-97A9-42E8-9C71-999491E3AFAC
export const XMP_UUID = Buffer.from('be7acfcb97a942e89c71999491e3afac', 'hex');

// IPTC "composite with trained algorithmic media": the reel mixes non-AI motion
// graphics with AI voice and music — the accurate IPTC term, and the same one
// the article JSON-LD already uses (server.js digitalSourceType).
export const VIDEO_DIGITAL_SOURCE_TYPE =
  'http://cv.iptc.org/newscodes/digitalsourcetype/compositeWithTrainedAlgorithmicMedia';

export function buildVideoXmp({ description = 'Contains AI-generated voiceover and music.' } = {}) {
  const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return `<?xpacket begin="\uFEFF" id="W5M0MpCehiHzreSzNTczkc9d"?>
<x:xmpmeta xmlns:x="adobe:ns:meta/">
 <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
  <rdf:Description rdf:about=""
    xmlns:Iptc4xmpExt="http://iptc.org/std/Iptc4xmpExt/2008-02-29/"
    xmlns:dc="http://purl.org/dc/elements/1.1/"
    xmlns:xmp="http://ns.adobe.com/xap/1.0/">
   <Iptc4xmpExt:DigitalSourceType>${VIDEO_DIGITAL_SOURCE_TYPE}</Iptc4xmpExt:DigitalSourceType>
   <xmp:CreatorTool>Forge Intelligence</xmp:CreatorTool>
   <dc:description>
    <rdf:Alt><rdf:li xml:lang="x-default">${esc(description)}</rdf:li></rdf:Alt>
   </dc:description>
  </rdf:Description>
 </rdf:RDF>
</x:xmpmeta>
<?xpacket end="w"?>`;
}

// Walk top-level boxes. Returns [{ type, start, size, uuid? }] or null when the
// buffer is not a well-formed box sequence (so we never "fix" a non-MP4).
export function topLevelBoxes(buf) {
  const boxes = [];
  let off = 0;
  while (off < buf.length) {
    if (off + 8 > buf.length) return null;
    let size = buf.readUInt32BE(off);
    const type = buf.toString('latin1', off + 4, off + 8);
    let header = 8;
    if (size === 1) {
      if (off + 16 > buf.length) return null;
      const big = buf.readBigUInt64BE(off + 8);
      if (big > BigInt(Number.MAX_SAFE_INTEGER)) return null;
      size = Number(big);
      header = 16;
    } else if (size === 0) {
      size = buf.length - off; // box runs to EOF
    }
    if (size < header || off + size > buf.length) return null;
    const box = { type, start: off, size };
    if (type === 'uuid' && size >= header + 16) box.uuid = buf.subarray(off + header, off + header + 16);
    boxes.push(box);
    off += size;
  }
  return boxes;
}

export function hasXmpUuidBox(buf) {
  const boxes = topLevelBoxes(buf);
  return !!boxes && boxes.some((b) => b.uuid && b.uuid.equals(XMP_UUID));
}

// Append an XMP uuid box. Idempotent: returns the input untouched if one is
// already present. Throws on a buffer that is not a valid MP4 box sequence, or
// whose last box runs to EOF (size 0) — appending after it would corrupt it.
export function appendXmpToMp4(buf, xmp = buildVideoXmp()) {
  const boxes = topLevelBoxes(buf);
  if (!boxes || !boxes.length || boxes[0].type !== 'ftyp') throw new Error('not an ISO BMFF/MP4 file');
  if (boxes.some((b) => b.uuid && b.uuid.equals(XMP_UUID))) return buf;
  if (buf.readUInt32BE(boxes[boxes.length - 1].start) === 0) throw new Error('last box runs to EOF; cannot append');
  const payload = Buffer.from(xmp, 'utf8');
  const header = Buffer.alloc(8);
  header.writeUInt32BE(8 + 16 + payload.length, 0);
  header.write('uuid', 4, 'latin1');
  return Buffer.concat([buf, header, XMP_UUID, payload]);
}
