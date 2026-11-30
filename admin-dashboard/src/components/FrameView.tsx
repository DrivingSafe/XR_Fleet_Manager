import { useEffect, useRef } from 'react';
import type { DeviceFrame } from '../hooks/frameStore';

export type FrameViewMode = 'crop' | 'blend' | 'mono' | 'sbs';

interface Props {
  frame: DeviceFrame;
  alt: string;
  /**
   * - crop  : 방식 A — 좌안 중앙 16:9 크롭 (검은 렌즈 테두리 제거, 선명함)
   * - blend : 방식 B — 좌·우안 수평 보정 50:50 합성 + 중앙 크롭 (Canvas)
   * - mono  : 좌안 전체 (테두리 포함)
   * - sbs   : 양안 원본 전체
   */
  mode?: FrameViewMode;
  /** blend 모드에서 좌·우안 수평 정렬 오프셋 (단안 폭 대비 %, 기본 4) */
  blendShiftPct?: number;
  className?: string;
}

export default function FrameView({ frame, alt, mode = 'crop', blendShiftPct = 4, className = '' }: Props) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const src = frame.src;

  useEffect(() => {
    if (mode !== 'blend' || frame.singleEye) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    let cancelled = false;
    const img = new Image();
    img.onload = () => {
      if (cancelled) return;
      const halfW = img.naturalWidth / 2;
      const fullH = img.naturalHeight;
      if (halfW <= 0 || fullH <= 0) return;

      // 가장자리 검은 비네팅(12%) 제거 + 좌·우안 수평 오프셋 보정
      const marginX = halfW * 0.12;
      const marginY = fullH * 0.12;
      const cropW = Math.max(1, Math.round(halfW - marginX * 2));
      const cropH = Math.max(1, Math.round(fullH - marginY * 2));
      const shiftPx = (blendShiftPct / 100) * halfW;

      if (canvas.width !== cropW || canvas.height !== cropH) {
        canvas.width = cropW;
        canvas.height = cropH;
      }
      const ctx = canvas.getContext('2d');
      if (!ctx) return;

      ctx.globalAlpha = 1;
      ctx.fillStyle = '#000';
      ctx.fillRect(0, 0, cropW, cropH);

      // 좌안 (오른쪽으로 shiftPx/2 이동해 중앙 정렬)
      const lx = Math.max(0, Math.min(halfW - cropW, marginX - shiftPx / 2));
      ctx.drawImage(img, lx, marginY, cropW, cropH, 0, 0, cropW, cropH);

      // 우안 (왼쪽으로 shiftPx/2 이동해 50% 블렌딩)
      const rx = halfW + Math.max(0, Math.min(halfW - cropW, marginX + shiftPx / 2));
      ctx.globalAlpha = 0.5;
      ctx.drawImage(img, rx, marginY, cropW, cropH, 0, 0, cropW, cropH);
      ctx.globalAlpha = 1;
    };
    img.src = src;
    return () => {
      cancelled = true;
    };
  }, [src, mode, blendShiftPct]);

  // 전송 단계에서 이미 단안(좌안)으로 크롭된 프레임인 경우
  if (frame.singleEye) {
    if (mode === 'crop') {
      return (
        <div className={`relative h-full w-full overflow-hidden bg-black ${className}`}>
          <img
            src={src}
            alt={alt}
            decoding="async"
            draggable={false}
            className="absolute inset-0 h-full w-full object-cover"
            style={{ transform: 'scale(1.32)', transformOrigin: '50% 50%' }}
          />
        </div>
      );
    }
    return (
      <div className={`relative h-full w-full overflow-hidden bg-black ${className}`}>
        <img src={src} alt={alt} decoding="async" draggable={false} className="absolute inset-0 h-full w-full object-cover" />
      </div>
    );
  }

  if (mode === 'sbs') {
    return (
      <div className={`relative h-full w-full overflow-hidden bg-black ${className}`}>
        <img src={src} alt={alt} decoding="async" draggable={false} className="absolute inset-0 h-full w-full object-contain" />
      </div>
    );
  }

  if (mode === 'blend') {
    return (
      <div className={`relative h-full w-full overflow-hidden bg-black ${className}`}>
        <canvas ref={canvasRef} aria-label={alt} className="absolute inset-0 h-full w-full object-cover" />
      </div>
    );
  }

  if (mode === 'crop') {
    return (
      <div className={`relative h-full w-full overflow-hidden bg-black ${className}`}>
        <img
          src={src}
          alt={alt}
          decoding="async"
          draggable={false}
          className="absolute inset-y-0 left-0 h-full w-[200%] max-w-none object-cover object-left"
          style={{ transform: 'scale(1.32)', transformOrigin: '25% 50%' }}
        />
      </div>
    );
  }

  // mono: 좌안 전체
  return (
    <div className={`relative h-full w-full overflow-hidden bg-black ${className}`}>
      <img
        src={src}
        alt={alt}
        decoding="async"
        draggable={false}
        className="absolute inset-y-0 left-0 h-full w-[200%] max-w-none object-cover object-left"
      />
    </div>
  );
}
