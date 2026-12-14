import './AiMediaCredit.css';

// EU AI Act Art. 50(4) — human-visible disclosure on every Forge surface that
// renders AI-generated media (#460). Images come from fal.ai generation; reels
// carry AI voiceover + AI music. Disclosure is for our own pages only (Brian,
// #460) — media published out to LinkedIn/X/Ghost/Webflow is not labelled.
//
//  - variant "overlay": absolutely positioned on the image; the parent must be
//    position:relative (add className="ai-credit-host" if it isn't already).
//  - variant "inline": a muted caption line under the media.
type Props = {
  kind?: 'image' | 'video';
  variant?: 'overlay' | 'inline';
  corner?: 'br' | 'bl';
};

export const AI_IMAGE_CREDIT = 'AI illustration courtesy of fal.ai';
export const AI_VIDEO_CREDIT = 'AI-generated voiceover and music';

export function AiMediaCredit({ kind = 'image', variant = 'overlay', corner = 'br' }: Props) {
  const text = kind === 'video' ? AI_VIDEO_CREDIT : AI_IMAGE_CREDIT;
  const cls = variant === 'inline'
    ? 'ai-credit ai-credit-inline'
    : `ai-credit ai-credit-overlay ai-credit-${corner}`;
  return <span className={cls} data-ai-disclosure={kind}>{text}</span>;
}

export default AiMediaCredit;
