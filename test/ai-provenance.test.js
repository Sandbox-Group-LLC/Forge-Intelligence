import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  hasAiProvenanceMarking, appendXmpToMp4, hasXmpUuidBox, topLevelBoxes,
  buildVideoXmp, XMP_UUID, VIDEO_DIGITAL_SOURCE_TYPE,
} from '../src/server/ai-provenance.js';
import { s3KeyFromOutputUrl } from '../src/server/video.js';

vi.mock('../src/server/llm.js', () => ({ anthropic: { messages: { create: vi.fn() } }, claudeText: () => '' }));

// Minimal ISO BMFF: ftyp + moov + mdat. Enough for the box walker; the real
// ffmpeg-produced MP4 round trip is verified in the PR (exiftool + ffprobe).
function box(type, payload = Buffer.alloc(0)) {
  const h = Buffer.alloc(8);
  h.writeUInt32BE(8 + payload.length, 0);
  h.write(type, 4, 'latin1');
  return Buffer.concat([h, payload]);
}
const MP4 = Buffer.concat([
  box('ftyp', Buffer.from('isom\0\0\x02\0isomiso2avc1mp41', 'latin1')),
  box('moov', Buffer.alloc(32, 1)),
  box('mdat', Buffer.alloc(64, 7)),
]);

describe('hasAiProvenanceMarking (images)', () => {
  it('detects a C2PA JUMBF manifest label', () => {
    const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xeb]), Buffer.from('JPjumb....c2pa.manifest'), Buffer.from([0xff, 0xd9])]);
    expect(hasAiProvenanceMarking(jpeg)).toBe(true);
  });
  it('detects the IPTC trainedAlgorithmicMedia XMP tag alone', () => {
    const xmp = Buffer.from('<Iptc4xmpExt:DigitalSourceType>http://cv.iptc.org/newscodes/digitalsourcetype/trainedAlgorithmicMedia</Iptc4xmpExt:DigitalSourceType>');
    expect(hasAiProvenanceMarking(xmp)).toBe(true);
  });
  it('rejects an unmarked image', () => {
    expect(hasAiProvenanceMarking(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9]))).toBe(false);
    expect(hasAiProvenanceMarking(Buffer.alloc(0))).toBe(false);
    expect(hasAiProvenanceMarking(null)).toBe(false);
  });
});

describe('appendXmpToMp4 (video)', () => {
  it('appends one XMP uuid box after the existing boxes, leaving them byte-identical', () => {
    const out = appendXmpToMp4(MP4);
    expect(out.subarray(0, MP4.length).equals(MP4)).toBe(true);
    const boxes = topLevelBoxes(out);
    expect(boxes.map((b) => b.type)).toEqual(['ftyp', 'moov', 'mdat', 'uuid']);
    expect(boxes[3].uuid.equals(XMP_UUID)).toBe(true);
    const xmp = out.subarray(boxes[3].start + 24).toString('utf8');
    expect(xmp).toContain(VIDEO_DIGITAL_SOURCE_TYPE);
    expect(xmp).toContain('AI-generated voiceover and music');
    expect(hasXmpUuidBox(out)).toBe(true);
  });
  it('is idempotent', () => {
    const once = appendXmpToMp4(MP4);
    expect(appendXmpToMp4(once)).toBe(once);
  });
  it('refuses a non-MP4 buffer', () => {
    expect(() => appendXmpToMp4(Buffer.from('not a video at all'))).toThrow();
    expect(() => appendXmpToMp4(box('moov'))).toThrow(/ISO BMFF/);
  });
  it('refuses when the last box runs to EOF (size 0)', () => {
    const tail = box('mdat', Buffer.alloc(8));
    tail.writeUInt32BE(0, 0);
    expect(() => appendXmpToMp4(Buffer.concat([box('ftyp', Buffer.alloc(8)), tail]))).toThrow(/EOF/);
  });
  it('emits well-formed XMP', () => {
    const x = buildVideoXmp({ description: 'a < b & c' });
    expect(x).toContain('a &lt; b &amp; c');
    expect(x.startsWith('<?xpacket begin=')).toBe(true);
    expect(x.trim().endsWith('<?xpacket end="w"?>')).toBe(true);
  });
});

describe('s3KeyFromOutputUrl', () => {
  it('extracts the object key from a Remotion output URL', () => {
    expect(s3KeyFromOutputUrl('https://remotionlambda-useast1-abc.s3.us-east-1.amazonaws.com/renders/xyz123/out.mp4'))
      .toBe('renders/xyz123/out.mp4');
    expect(s3KeyFromOutputUrl('https://b.s3.us-east-1.amazonaws.com/renders/a%20b/out.mp4')).toBe('renders/a b/out.mp4');
  });
});

describe('image generation fails closed without AI marking', () => {
  const realFetch = globalThis.fetch;
  afterEach(() => { globalThis.fetch = realFetch; vi.restoreAllMocks(); });


  function stubFal(imageBytes) {
    globalThis.fetch = vi.fn(async (url) => {
      if (String(url).startsWith('https://fal.run/')) {
        return { ok: true, json: async () => ({ images: [{ url: 'https://v3b.fal.media/files/x.jpg' }] }) };
      }
      return { ok: true, arrayBuffer: async () => imageBytes.buffer.slice(imageBytes.byteOffset, imageBytes.byteOffset + imageBytes.length) };
    });
  }

  it('returns the URL when the image carries C2PA/IPTC marking', async () => {
    const { generateHeroImage } = await import('../src/server/images.js');
    stubFal(Buffer.from('....c2pa....trainedAlgorithmicMedia....'));
    await expect(generateHeroImage('p')).resolves.toBe('https://v3b.fal.media/files/x.jpg');
  });

  it('throws (image not served) when the marking is missing', async () => {
    const { generateSocialImage } = await import('../src/server/images.js');
    vi.spyOn(console, 'error').mockImplementation(() => {});
    stubFal(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0xff, 0xd9]));
    await expect(generateSocialImage('p')).rejects.toThrow(/missing machine-readable AI marking/);
  });
});
